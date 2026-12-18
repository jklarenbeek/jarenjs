import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { build } from 'esbuild';
import { gzipSync } from 'node:zlib';
import { AUTHORED_PEN_PROBES } from './lib/authored-pen-probes.js';
import { publicWorkspaces } from './generate-export-inventory.js';
import { CLOSURE_RUNS, measureClosures, serializeClosures, staleClosures } from './lib/node-closure.js';

const result = await build({
  stdin: {
    contents: "import { compileJSONPointer } from '@jarenjs/json'; export const getName = compileJSONPointer('/name');",
    resolveDir: process.cwd(),
    sourcefile: 'tree-shaking-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});

const bundleBytes = result.outputFiles[0].contents.length;
const output = Object.values(result.metafile.outputs)[0];
const unwantedBytes = Object.entries(output.inputs)
  .filter(([file, info]) => file.includes('/query/') && info.bytesInOutput > 0);

if (bundleBytes > 2500)
  throw new Error(`JSON Pointer bundle grew to ${bundleBytes} bytes.`);
if (unwantedBytes.length > 0)
  throw new Error(`Unrelated query modules survived tree shaking: ${unwantedBytes.map(([file]) => file).join(', ')}`);

console.log(`Tree-shaking smoke test passed (${bundleBytes} byte JSON Pointer bundle).`);

// The `.` entry of @jarenjs/contract must not pull @jarenjs/emit (a
// dependency reached only from the ./project subpath) into a bundle
// that never imports ./project — sideEffects:false is what a bundler
// needs to drop it, and this is the proof it stays droppable.
const contractResult = await build({
  stdin: {
    contents: "import { compileContract } from '@jarenjs/contract'; export const c = compileContract({ $contract: '0.1', operations: { a: { kind: 'read', output: true, http: { method: 'GET', path: '/a' } } } });",
    resolveDir: process.cwd(),
    sourcefile: 'contract-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});

const contractInputs = Object.values(contractResult.metafile.outputs)[0].inputs;
if (Object.keys(contractResult.metafile.inputs).some(file => file.endsWith('/continuation-node.js')))
  throw new Error('The browser contract entry pulled in its optional Node continuation adapter.');
const emitLeak = Object.entries(contractInputs)
  .filter(([file, info]) => (file.includes('packages/emit/') || file.includes('contract/src/project/')) && info.bytesInOutput > 0);
if (emitLeak.length > 0)
  throw new Error(`The contract '.' entry pulled projection modules into the bundle: ${emitLeak.map(([file]) => file).join(', ')}`);

console.log('Tree-shaking smoke test passed (the contract "." entry carries no emit/projection modules).');

// The default calendar language must stay separable from the opt-in
// `Intl` one — that is the whole reason the repository owns the month
// names — and from the seventeen packs, which each construct `Intl`
// singletons at module load. `sideEffects:false` is what lets a bundler
// drop them; this is the proof it still can.
const localesResult = await build({
  stdin: {
    contents: "import { compileDateLocale } from '@jarenjs/locales';"
      + " export const names = compileDateLocale().names;",
    resolveDir: process.cwd(),
    sourcefile: 'locales-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});

const localeInputs = Object.values(localesResult.metafile.outputs)[0].inputs;
const intlLeak = Object.entries(localeInputs)
  .filter(([file, info]) => /packages\/locales\/src\/intl-(dates|zones)\.js$/.test(file) && info.bytesInOutput > 0);
if (intlLeak.length > 0)
  throw new Error(`compileDateLocale pulled an opt-in Intl provider into the bundle: ${intlLeak.map(([file]) => file).join(', ')}`);

const packLeak = Object.entries(localeInputs)
  .filter(([file, info]) => /packages\/locales\/src\/(ar|de|es|fr|ja|ko|nl|pt|ru|tr|zh-tw)\.js$/.test(file)
    && info.bytesInOutput > 0);
if (packLeak.length > 0)
  throw new Error(`compileDateLocale pulled locale packs into the bundle: ${packLeak.map(([file]) => file).join(', ')}`);

console.log('Tree-shaking smoke test passed (compileDateLocale carries neither Intl provider and no locale pack).');

// `@jarenjs/core/calendar` resolves a local time through an injected
// provider: importing it - recurrence and series expansion included -
// must carry no zone data of its own, so no locale pack, no opt-in Intl
// provider, and no series module (the zone seam's types are JSDoc only).
const calendarResult = await build({
  stdin: {
    contents: "import { resolveLocal, classifyLocal, isZone, assertZone, todayIn, dateValue, floatingValue, utcValue,"
      + ' zonedValue, dateRangeValue, parseTemporal, bindFloating, toUtc, shiftCivil, splitByCivilDay,'
      + ' compileRecurrence, expandRecurrence, nextOccurrences, formatRRule, RECURRENCE_LIMITS,'
      + " defineSeries, expandSeries, weeklyPattern } from '@jarenjs/core/calendar';"
      + ' export { resolveLocal, classifyLocal, isZone, assertZone, todayIn, dateValue, floatingValue, utcValue,'
      + ' zonedValue, dateRangeValue, parseTemporal, bindFloating, toUtc, shiftCivil, splitByCivilDay,'
      + ' compileRecurrence, expandRecurrence, nextOccurrences, formatRRule, RECURRENCE_LIMITS,'
      + ' defineSeries, expandSeries, weeklyPattern };',
    resolveDir: process.cwd(),
    sourcefile: 'calendar-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});
const calendarLeak = Object.entries(Object.values(calendarResult.metafile.outputs)[0].inputs)
  .filter(([file, info]) => /packages\/locales\/|packages\/core\/src\/series\//.test(file) && info.bytesInOutput > 0);
if (calendarLeak.length > 0)
  throw new Error(`@jarenjs/core/calendar pulled zone data or a series module into the bundle: ${calendarLeak.map(([file]) => file).join(', ')}`);
console.log(`Tree-shaking smoke test passed (${calendarResult.outputFiles[0].contents.length} byte calendar bundle carries no locale, Intl provider or series module).`);

// Availability is the calendar's one door into the series kernel: it
// evaluates layers with the interval algebra and searches slots with
// `findSlots`. It still carries no zone data, and of the kernel only
// the interval algebra and what it reads (normalization, selectors).
const availabilityResult = await build({
  stdin: {
    contents: "import { evaluateAvailability, availabilityOf, freeBusy, findAvailableSlots, AVAILABILITY_LIMITS } from '@jarenjs/core/calendar';"
      + ' export { evaluateAvailability, availabilityOf, freeBusy, findAvailableSlots, AVAILABILITY_LIMITS };',
    resolveDir: process.cwd(),
    sourcefile: 'availability-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});
const availabilityLeak = Object.entries(Object.values(availabilityResult.metafile.outputs)[0].inputs)
  .filter(([file, info]) => info.bytesInOutput > 0 && (/packages\/locales\//.test(file)
    || (/packages\/core\/src\/series\//.test(file) && !/packages\/core\/src\/series\/(interval|normalize|selector)\.js$/.test(file))));
if (availabilityLeak.length > 0)
  throw new Error(`calendar availability pulled zone data or a series module past the interval algebra into the bundle: ${availabilityLeak.map(([file]) => file).join(', ')}`);
console.log(`Tree-shaking smoke test passed (${availabilityResult.outputFiles[0].contents.length} byte availability bundle carries no locale and no series module past the interval algebra).`);

// The series kernel stays recurrence-free: importing every export of
// `@jarenjs/core/series`, the interval helpers included, carries no
// calendar module and no zone data.
const seriesNames = Object.keys(await import('@jarenjs/core/series')).join(', ');
const seriesResult = await build({
  stdin: {
    contents: `import { ${seriesNames} } from '@jarenjs/core/series'; export { ${seriesNames} };`,
    resolveDir: process.cwd(),
    sourcefile: 'series-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});
const seriesLeak = Object.entries(Object.values(seriesResult.metafile.outputs)[0].inputs)
  .filter(([file, info]) => /packages\/locales\/|packages\/core\/src\/calendar\//.test(file) && info.bytesInOutput > 0);
if (seriesLeak.length > 0)
  throw new Error(`@jarenjs/core/series pulled a calendar module or zone data into the bundle: ${seriesLeak.map(([file]) => file).join(', ')}`);
console.log(`Tree-shaking smoke test passed (${seriesResult.outputFiles[0].contents.length} byte series bundle carries no calendar module and no zone data).`);

// The assignment engine is pure JSON in and out: importing every export
// of `@jarenjs/core/assign` carries no calendar, series or zone data and
// nothing from a storage package.
const assignNames = Object.keys(await import('@jarenjs/core/assign')).join(', ');
const assignResult = await build({
  stdin: {
    contents: `import { ${assignNames} } from '@jarenjs/core/assign'; export { ${assignNames} };`,
    resolveDir: process.cwd(),
    sourcefile: 'assign-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});
const assignLeak = Object.entries(Object.values(assignResult.metafile.outputs)[0].inputs)
  .filter(([file, info]) => /packages\/locales\/|packages\/db\/|packages\/core\/src\/(calendar|series|dates)\//.test(file) && info.bytesInOutput > 0);
if (assignLeak.length > 0)
  throw new Error(`@jarenjs/core/assign pulled a calendar, series, date, locale or storage module into the bundle: ${assignLeak.map(([file]) => file).join(', ')}`);
console.log(`Tree-shaking smoke test passed (${assignResult.outputFiles[0].contents.length} byte assign bundle carries no calendar, series, date, locale or storage module).`);

// The civil-day seam is where the calendar enters assignment scoring, and
// only for a host that imports it: it carries the calendar's splitting
// code but no zone data (the provider is the host's) and no storage.
const assignDaysResult = await build({
  stdin: {
    contents: `import { civilDays } from '@jarenjs/core/assign/days'; export { civilDays };`,
    resolveDir: process.cwd(),
    sourcefile: 'assign-days-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});
const assignDaysLeak = Object.entries(Object.values(assignDaysResult.metafile.outputs)[0].inputs)
  .filter(([file, info]) => /packages\/locales\/|packages\/db\//.test(file) && info.bytesInOutput > 0);
if (assignDaysLeak.length > 0)
  throw new Error(`@jarenjs/core/assign/days pulled a locale or storage module into the bundle: ${assignDaysLeak.map(([file]) => file).join(', ')}`);
console.log(`Tree-shaking smoke test passed (${assignDaysResult.outputFiles[0].contents.length} byte assign/days bundle carries no zone data or storage module).`);

// Every `@jarenjs/linq` subpath's measured size, collected as the probes
// run and checked against docs/CONSUMING.md's table at the end: a price
// this repository publishes is a price this gate measured, so it can go
// stale only by failing here (report the loss).
/** @type {Map<string, number>} */
const linqBundles = new Map();

// The schema pen (`@jarenjs/linq/schema`) is a subpath a consumer may take
// WITHOUT the chain: a schema-only bundle must carry none of the chain's
// modules and no engine (the pen imports no `@jarenjs/json`, `validate`,
// `emit` or `db`). Two things ride along by construction and are part of
// the measured ceiling: the recording proxy in `expression.js`, which
// `check()` captures `$query` through (a class method cannot be shaken),
// and every factory function, built as one closure per class set so the
// model pen constructs its subclasses through the same wiring. Conversely a chain-only bundle carries nothing from the
// pen's directory: the chain recognises a builder by a registry symbol, not
// by an import.
const schemaResult = await build({
  stdin: {
    contents: "import * as s from '@jarenjs/linq/schema'; export const U = s.object({ id: s.string() }).schema;",
    resolveDir: process.cwd(),
    sourcefile: 'schema-pen-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});

const schemaBytes = schemaResult.outputFiles[0].contents.length;
linqBundles.set('schema', schemaBytes);
const schemaInputs = Object.values(schemaResult.metafile.outputs)[0].inputs;
const chainLeak = Object.entries(schemaInputs)
  .filter(([file, info]) => /packages\/linq\/src\/(sequence|document|async|concurrency|provider|sources|schema-of)\.js$/.test(file)
    && info.bytesInOutput > 0);
if (chainLeak.length > 0)
  throw new Error(`The schema pen pulled chain modules into the bundle: ${chainLeak.map(([file]) => file).join(', ')}`);
const engineLeak = Object.entries(schemaInputs)
  .filter(([file, info]) => /packages\/(json|validate|emit|db|formats|refs)\//.test(file) && info.bytesInOutput > 0);
if (engineLeak.length > 0)
  throw new Error(`The schema pen pulled an engine into the bundle: ${engineLeak.map(([file]) => file).join(', ')}`);
// The budget includes the shared JSON boundary's name-map validation and
// the pen's many-to-many relation lowering through the join root. Their
// diagnostics belong in this bundle: keep useful refusals within the
// budget rather than shortening messages to hide unrelated growth.
// Raised to 38,600 (measured 38528): the shared capture refuses a callback that reads its argument and answers a plain boolean (511) and explains the destructuring read it names (269).
// Raised to 39,000 (measured 38910): the pen boundary that copies caller JSON and words the refusal of a symbol or a prototype-less value add 382.
// Raised to 39,400 (measured 39300): core's deepFreeze, which every pen shares, freezing beneath an already frozen root with a memo of whole frozen subtrees and a cycle guard add 390.
// Raised to 39,700 (measured 39686): the shared capture's coded refusal of JSON.stringify on a captured value add 386.
// Raised to 40,000 (measured 39955): the shared capture's coded refusal of an argument handed to an aggregate of a captured value add 269.
// Raised to 42,000 (measured 41891): the shared capture's coded refusal of an array method called on a member, with the query spelling it names add 1936.
// Raised to 42,300 (measured 42263): the shared capture's refusal to coerce a method read without its call add 391.
// Raised to 44,600 (measured 44599): the shared capture's coded refusal of every array and string method on a member, and the predicate a to-many relation's array method needs, add 2336.
// Raised to 45,300 (measured 45247): the shared capture's reading of an index off a relation as a hop for in() and all() add 648.
// Raised to 45,400 (measured 45306): core's shared-value equality and key helpers the schema pen carries add 26.
// Raised to 45,900 (measured 45829): core's deepFreeze freezing past 256 levels on its own frames, which every pen shares, add 523.
// Raised to 46,300 (measured 46221): the captured expression's coded refusal of a member read off a method read without its call, which every pen shares (expression 392) add 392.
// Raised to 47,500 (measured 47448): core's cloneJson copying past 256 levels on its own frames and refusing a cycle at the member that closes it, which every pen shares (object 630, walk 597) add 1227.
// Raised to 47,600 (measured 47577): a method read's own function members refused as a member read off it is, with call, apply and bind still calling it, which every pen shares (expression 129) add 129.
// Raised to 47,700 (measured 47615): the builder's date format taking a zone operand, which every pen shares (expression 38).
// Raised to 47,800 (measured 47750): the captured expression's instantOf and wallClock for the query language's $instant and $wall, which every pen shares (expression 107).
// Raised to 48,100 (measured 48091): core's escapePointerToken, isStringWhiteSpace, compareCodePoints, kebabCase and the case predicates refusing a non-string with a named TypeError, which every pen reaches through escapePointerToken (string 341).
// Raised to 48,400 (measured 48393): the shared capture's coded refusal of a cyclic value, which every pen shares (expression 301).
if (schemaBytes > 48400)
  throw new Error(`The schema pen bundle grew to ${schemaBytes} bytes.`);

console.log(`Tree-shaking smoke test passed (${schemaBytes} byte schema-pen bundle; no chain module, no engine).`);

const chainResult = await build({
  stdin: {
    contents: "import { from } from '@jarenjs/linq'; export const rows = from([1]).toArray();",
    resolveDir: process.cwd(),
    sourcefile: 'chain-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});

const chainBytes = chainResult.outputFiles[0].contents.length;
linqBundles.set('chain', chainBytes);
const chainInputs = Object.values(chainResult.metafile.outputs)[0].inputs;
// What of the chain bundle is the CHAIN, and what is the engine under
// it. QUERY-PEN.md §17 publishes both, because "173 kB" alone reads as
// the price of the fluent surface when it is mostly the price of running
// a query at all.
const chainOwnBytes = Object.entries(chainInputs)
  .filter(([file]) => file.includes('packages/linq/src/'))
  .reduce((total, [, info]) => total + info.bytesInOutput, 0);
const penLeak = Object.entries(chainInputs)
  .filter(([file, info]) => file.includes('packages/linq/src/schema/') && info.bytesInOutput > 0);
if (penLeak.length > 0)
  throw new Error(`The chain pulled the schema pen into the bundle: ${penLeak.map(([file]) => file).join(', ')}`);
// The package's one runtime edge is the client subpath's (`./db` imports
// the store, the validator and the formats as optional peers): the `.`
// entry carries no client module and not one byte of the three, so a
// consumer of the chain alone installs nothing new.
const chainClientLeak = Object.entries(chainInputs)
  .filter(([file, info]) => file.includes('packages/linq/src/db/') && info.bytesInOutput > 0);
if (chainClientLeak.length > 0)
  throw new Error(`The chain pulled the client into the bundle: ${chainClientLeak.map(([file]) => file).join(', ')}`);
const chainEdgeLeak = Object.entries(chainInputs)
  .filter(([file, info]) => /packages\/(db|validate|formats|emit|refs)\//.test(file) && info.bytesInOutput > 0);
if (chainEdgeLeak.length > 0)
  throw new Error(`The chain pulled an optional peer into the bundle: ${chainEdgeLeak.map(([file]) => file).join(', ')}`);
// Measured 189359 bytes once the query engine's English message catalog
// rode with it (queryMessagesEn, 12350 bytes of the bundle): every refusal
// names its message, and a locale pack can translate it. Measured 209715
// once the engine wrote and read numbers (QUERY-FORMAT 8.5, 8.7): the F&O
// picture formatter (5193 bytes), the unit registry $quantity converts
// through with its alias table (5603), the seven operators' entries,
// checks and f64 helpers (5678), their 25 English messages (2293) and
// exact decimal rounding (1518). Measured 210541 once $quantity converted
// the decimal its text writes exactly — the core decimal helpers and a unit
// index (the exact path) — and $max/$min ordered signed zeros as IEEE 754:
// 826 bytes.
// Measured 213563 once the capture recorded faithfully and the options of
// the chain's modules became closed vocabularies (each refusal names the
// nearest member): the capture root and expression recording add 1113
// (expression 911, capture-root 202), the document, sequence, async and
// concurrency modules 1417, the JSONPath filter depth counter 91 and the
// RFC 3339 edges 90, less 85 in the query operators.
// Measured 216582 once overlapping intervals joined through an interval
// index with every join probe built on first use (2042), the shared capture
// refused a callback that reads its argument and answers a plain boolean
// (513) and explained the destructuring read it names (209), and the
// compiled query caches were keyed by member order (255).
// Raised to 216,800 (measured 216793): the sequence's per-run bindings, caller JSON copied at its boundary and the bounded push queue add 211.
// Raised to 217,400 (measured 217345): core's deepFreeze, which every pen shares, freezing beneath an already frozen root with a memo of whole frozen subtrees and a cycle guard, and the sequence code it carries add 552.
// Raised to 218,500 (measured 218468): core's corrected date, month, grapheme and moving-average helpers the engine carries add 1123.
// Raised to 218,700 (measured 218633): the engine's group-key identity for bigints and undefined members add 165.
// Raised to 219,200 (measured 219196): core's occupied-bucket resample walk and nearest-rank quantiles the engine carries add 563.
// Raised to 219,600 (measured 219582): the shared capture's coded refusal of JSON.stringify on a captured value add 386.
// Raised to 220,200 (measured 220136): the resample fill's bucket budget the chain's series operators carry adds 554.
// Raised to 220,900 (measured 220897): the shared capture's coded refusal of an argument handed to an aggregate of a captured value and the range join's bounds check add 761.
// Raised to 223,000 (measured 222962): the shared capture's coded refusal of an array method called on a member, with the query spelling it names, and the chain's record of the source it was built over add 2065.
// Raised to 223,600 (measured 223527): the Sequence aggregates' refusal of an argument they never read add 565.
// Raised to 224,600 (measured 224523): the remaining Sequence members' refusal of a predicate, selector or default they never read add 996.
// Raised to 226,400 (measured 226328): every Sequence member's refusal of an argument it never reads, read from one table add 1805.
// Raised to 226,500 (measured 226411): from()'s refusal of a trailing argument add 102.
// Raised to 226,900 (measured 226802): the shared capture's refusal to coerce a method read without its call add 391.
// Raised to 229,200 (measured 229144): the shared capture's coded refusal of every array and string method on a member, and the predicate a to-many relation's array method needs, add 2342.
// Raised to 229,300 (measured 229209): a handle's check of the source a chain was built over add 65.
// Raised to 229,900 (measured 229858): the shared capture's reading of an index off a relation as a hop for in() and all() add 649.
// Raised to 230,500 (measured 230428): the chart pen's right value axis and the shared capture's bounds add 570.
// Raised to 230,600 (measured 230506): the descent refusal's message id and docPath add 78.
// Raised to 231,500 (measured 231415): the join table's query root and the message vocabulary's new keyword and descent ids add 909.
// Raised to 232,600 (measured 232511): the message vocabulary's ids for the five keyword messages, the resolved bound and the failed load, and core's located cycle refusal add 1096.
// Raised to 240,600 (measured 240544): the geometry walks' coded cycle and depth refusal with their stack-free fallback past 256 levels (core walk), the keyed operators' located cycle and depth refusal and the shared-value key in linear space, and the descent segment's cycle refusal add 8033.
// Raised to 244,400 (measured 244372): core's linear-time equality and linear-space keys over shared values (2833) and the documented answers for malformed geometry positions add 3828, net of the shared geometry walker's 798 saved.
// Raised to 245,700 (measured 245689): the locale number syntax core's parseNumber and $quantity now share (net 528), the coded over-long key and the host-string bound (364), and the geometry reading of a position that is no number pair (425) add 1317.
// Raised to 247,200 (measured 247106): equality and ordering of dates, patterns and big integers by value (523), the join's NaN key matching the scan (385), missing geometry positions answered as documented (331), the refused leading zero group (94) and the thenable check refusal add 1417.
// Raised to 248,700 (measured 248608): the query engine's position-finding string operators, pattern tokenize, translate and the coded $error operator add 1670.
// Raised to 249,200 (measured 249134): core's deep equality and freezing past 256 levels on their own frames (object 526) add 526.
// Raised to 250,900 (measured 250815): a window over a declared root closed as a FLWOR with a one-item projection folded inside it (document 1036, sequence 68), the async cursor's FLWOR over an untouched root (async 185) and the captured expression's coded refusal of a member read off a method read (expression 392) add 1681.
// Raised to 251,100 (measured 251016): a method read's own function members refused as a member read off it is, with call, apply and bind still calling it, which every pen shares (expression 129).
// Raised to 251,500 (measured 251411): semanticKey's memo of a wholly frozen tree, which the chain carries (object 395) add 395.
// Raised to 251,600 (measured 251544): an unknown operator's hint falling back to the suite's nearest-name rule over the operators the key extends or abbreviates (normalize 133).
// Raised to 254,100 (measured 254002): `$date-format`'s zone operand, written on a zone provider's wall clock, with its refusals as catalog messages, and the builder's verbatim zone operand (operators 1673, messages 607, normalize 97, expression 66, civil 16).
// Raised to 259,600 (measured 259579): the zone provider carried into a chain through from()'s runtime and zoneProvider options (runtime 1369, provider 951, option-variants 113, series 29, query index 23), $instant and $wall in the query language with their catalog messages and the calendar seam's brand (messages 803, operators 568, normalize 285, calendar-seam 52), unit factors held as exact definitions (convert registry 828, convert 473) and the captured expression's instantOf and wallClock (expression 107), net of the zone module's 52 saved.
// Raised to 259,800 (measured 259715): a message value holding a bigint wrapper object rendered as its digits, and an unserialisable value rendered by the fallback text instead of throwing (message 136).
// Raised to 260,500 (measured 260405): a store's compare guard on a call a row decides, which each comparison, $distinct, $index-of and grouping key hands its items to, with no equality bucket skipping a pair (operators 235, runtime 176, normalize 137, compile 83, index 59).
// Raised to 260,600 (measured 260598): an entity handle read as the chain over it as a join's inner side (async 193).
// Raised to 261,000 (measured 260936): the string helpers' named refusal of a non-string, which every chain reaches through core's string module (string 338).
// Raised to 261,600 (measured 261591): semanticKey joining a frozen tree remembered inside a per-call wrapper (object 655).
// Raised to 261,800 (measured 261742): core's escapePointerToken, isStringWhiteSpace, compareCodePoints, kebabCase and the case predicates refusing a non-string with a named TypeError (string 151).
// Raised to 263,000 (measured 262913): XQuery's fn:replace template read by the query's $replace, capture groups by F&O's rules and a refused template raising its named JQ2001 (operators 1171).
// Raised to 263,100 (measured 263012): the query engine's compiled English default spelling a bare formula reference and its query, which a host builds with no reason (messages 99).
// Raised to 263,400 (measured 263315): the shared capture's coded refusal of a cyclic value, which every pen shares (expression 301).
// Raised to 263,900 (measured 263780): the runtime record's default identifier building a v4 id from getRandomValues where randomUUID is missing, outside a secure context (runtime 465).
// Raised to 264,300 (measured 264241): a decimal format's secondary grouping size (Hindi's 12,34,567), which core's number syntax, $format-number and $quantity read, with its coded refusal (461).
if (chainBytes > 264300)
  throw new Error(`The chain bundle grew to ${chainBytes} bytes.`);

console.log(`Tree-shaking smoke test passed (${chainBytes} byte chain bundle; no schema-pen module, no client module, no store/validator/formats bytes).`);

// The chain and a pen SHARE the expression capture and the coded errors,
// and a bundler counts a shared module once — so the two figures do not
// add up, and QUERY-PEN.md §17 says by how much. Measured rather than
// asserted: the saving moves whenever `expression.js` does.
const chainPairResult = await build({
  stdin: {
    contents: "import { from } from '@jarenjs/linq'; import * as s from '@jarenjs/linq/schema'; "
      + "export const both = [from([1]).toArray(), s.object({ id: s.string() }).schema];",
    resolveDir: process.cwd(),
    sourcefile: 'chain-and-schema-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});
const chainPairBytes = chainPairResult.outputFiles[0].contents.length;
const chainSharedBytes = chainBytes + schemaBytes - chainPairBytes;
if (chainSharedBytes <= 0)
  throw new Error(`The chain and the schema pen share nothing (${chainPairBytes} bytes together).`);

console.log(`Tree-shaking smoke test passed (${chainOwnBytes} of the chain bundle's `
  + `${chainBytes} bytes are the chain's own modules; with the schema pen it is `
  + `${chainPairBytes}, sharing ${chainSharedBytes}).`);

// The model pen (`@jarenjs/linq/model`) subclasses the schema pen: a
// model-only bundle carries the schema pen's classes and no chain module,
// no store, no engine; and the schema pen never carries the model pen —
// the subclasses are built by the model subpath, not patched onto the
// base classes.
const modelResult = await build({
  stdin: {
    contents: "import * as m from '@jarenjs/linq/model'; export const M = m.defineModel({ entities: { User: m.object({ id: m.string().key().uuid() }) } });",
    resolveDir: process.cwd(),
    sourcefile: 'model-pen-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});

const modelBytes = modelResult.outputFiles[0].contents.length;
linqBundles.set('model', modelBytes);
const modelInputs = Object.values(modelResult.metafile.outputs)[0].inputs;
const modelChainLeak = Object.entries(modelInputs)
  .filter(([file, info]) => /packages\/linq\/src\/(sequence|document|async|concurrency|provider|sources|schema-of)\.js$/.test(file)
    && info.bytesInOutput > 0);
if (modelChainLeak.length > 0)
  throw new Error(`The model pen pulled chain modules into the bundle: ${modelChainLeak.map(([file]) => file).join(', ')}`);
const modelEngineLeak = Object.entries(modelInputs)
  .filter(([file, info]) => /packages\/(json|validate|emit|db|formats|refs)\//.test(file) && info.bytesInOutput > 0);
if (modelEngineLeak.length > 0)
  throw new Error(`The model pen pulled an engine or the store into the bundle: ${modelEngineLeak.map(([file]) => file).join(', ')}`);
// The budget includes member validation (column-bearing kinds, integer
// versions, the closed entity vocabulary, and valid rename hints), with
// diagnostics that explain the accepted spelling at build time. It also
// includes the same many-to-many relation lowering as the schema pen.
// Raised to 47,500 (measured 47317): the capture every pen shares records
// faithfully (740) and the entity vocabulary refuses more spellings (225).
// Raised to 50,300 (measured 50249): entity indexes — composite, unique and
// partial, with their conditions — ride in the pen (2149), and the shared capture refuses a callback that reads its argument and answers a plain boolean (514) and explains the destructuring read it names (269).
// Raised to 50,400 (measured 50322): the collection spec's `intervals` option
// and its closed entries (73).
// Raised to 50,800 (measured 50710): caller JSON copied at the pen boundary and worded refusals of symbol and prototype-less values add 388.
// Raised to 51,200 (measured 51102): core's deepFreeze, which every pen shares, freezing beneath an already frozen root with a memo of whole frozen subtrees and a cycle guard add 392.
// Raised to 51,500 (measured 51488): the shared capture's coded refusal of JSON.stringify on a captured value add 386.
// Raised to 51,800 (measured 51757): the shared capture's coded refusal of an argument handed to an aggregate of a captured value add 269.
// Raised to 53,700 (measured 53696): the shared capture's coded refusal of an array method called on a member, with the query spelling it names add 1939.
// Raised to 54,100 (measured 54068): the shared capture's refusal to coerce a method read without its call add 391.
// Raised to 56,500 (measured 56406): the shared capture's coded refusal of every array and string method on a member, and the predicate a to-many relation's array method needs, add 2338.
// Raised to 57,100 (measured 57054): the shared capture's reading of an index off a relation as a hop for in() and all() add 648.
// Raised to 57,200 (measured 57113): core's shared-value equality and key helpers the model pen carries add 26.
// Raised to 57,600 (measured 57500): an entity index's expression read, its members held to one top-level member each, add 387.
// Raised to 58,100 (measured 58023): core's deepFreeze freezing past 256 levels on its own frames, which every pen shares (object 523) add 523.
// Raised to 58,500 (measured 58415): the captured expression's coded refusal of a member read off a method read without its call, which every pen shares (expression 392) add 392.
// Raised to 59,700 (measured 59645): core's cloneJson copying past 256 levels on its own frames and refusing a cycle at the member that closes it, which every pen shares (object 629, walk 597, renames 4) add 1230.
// Raised to 59,800 (measured 59774): a method read's own function members refused as a member read off it is, with call, apply and bind still calling it, which every pen shares (expression 129).
// Raised to 59,900 (measured 59812): the builder's date format taking a zone operand, which every pen shares (expression 38).
// Raised to 60,100 (measured 60086): a collection's declared calendar members and an entity member's calendar kind (collection 128, entity 11), and the captured expression's instantOf and wallClock, which every pen shares (expression 107).
// Raised to 60,200 (measured 60122): an index's doubleOrder option, a boolean the builder checks and carries (collection 36).
// Raised to 60,500 (measured 60463): core's escapePointerToken, isStringWhiteSpace, compareCodePoints, kebabCase and the case predicates refusing a non-string with a named TypeError, which every pen reaches through escapePointerToken (string 341).
// Raised to 60,800 (measured 60765): the shared capture's coded refusal of a cyclic value, which every pen shares (expression 301).
if (modelBytes > 60800)
  throw new Error(`The model pen bundle grew to ${modelBytes} bytes.`);
const schemaModelLeak = Object.entries(schemaInputs)
  .filter(([file, info]) => file.includes('packages/linq/src/model/') && info.bytesInOutput > 0);
if (schemaModelLeak.length > 0)
  throw new Error(`The schema pen pulled the model pen into the bundle: ${schemaModelLeak.map(([file]) => file).join(', ')}`);

console.log(`Tree-shaking smoke test passed (${modelBytes} byte model-pen bundle; no chain module, no store; the schema pen carries no model module).`);

// The JSLT pen (`@jarenjs/linq/jslt`) writes stylesheets whose bodies are
// captures, so it carries `expression.js` (and the shared root capture) by
// construction — and nothing else of the chain: no sequence/document/
// provider module, no engine, and no schema module beyond `brand.js` (a
// `schema` match may be a builder; the brand is how the pen tells). The
// chain and the schema pen carry nothing from `jslt/` in return. The
// capture module is the one shared machine (a pen never re-implements it),
// so what it carries for the chain — the relation-hop lowering a member
// access dispatches to — rides into every pen bundle and is part of each
// measured ceiling.
const jsltResult = await build({
  stdin: {
    contents: "import { rule, stylesheet } from '@jarenjs/linq/jslt'; export const S = stylesheet([rule('$..price', (v) => v.mul(1.21))]);",
    resolveDir: process.cwd(),
    sourcefile: 'jslt-pen-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});

const jsltBytes = jsltResult.outputFiles[0].contents.length;
linqBundles.set('jslt', jsltBytes);
const jsltInputs = Object.values(jsltResult.metafile.outputs)[0].inputs;
const jsltChainLeak = Object.entries(jsltInputs)
  .filter(([file, info]) => /packages\/linq\/src\/(sequence|document|async|concurrency|provider|sources|schema-of)\.js$/.test(file)
    && info.bytesInOutput > 0);
if (jsltChainLeak.length > 0)
  throw new Error(`The JSLT pen pulled chain modules into the bundle: ${jsltChainLeak.map(([file]) => file).join(', ')}`);
const jsltSchemaLeak = Object.entries(jsltInputs)
  .filter(([file, info]) => /packages\/linq\/src\/schema\/(?!brand\.js)/.test(file) && info.bytesInOutput > 0);
if (jsltSchemaLeak.length > 0)
  throw new Error(`The JSLT pen pulled schema-pen modules into the bundle: ${jsltSchemaLeak.map(([file]) => file).join(', ')}`);
const jsltEngineLeak = Object.entries(jsltInputs)
  .filter(([file, info]) => /packages\/(json|validate|emit|db|formats|refs)\//.test(file) && info.bytesInOutput > 0);
if (jsltEngineLeak.length > 0)
  throw new Error(`The JSLT pen pulled an engine into the bundle: ${jsltEngineLeak.map(([file]) => file).join(', ')}`);
// Raised to 21,000 (measured 20668): the shared capture's faithful
// recording (740).
// Raised to 21,500 (measured 21448): the shared capture refuses a callback that reads its argument and answers a plain boolean (511) and explains the destructuring read it names (269).
// Raised to 21,900 (measured 21878): core's deepFreeze, which every pen shares, freezing beneath an already frozen root with a memo of whole frozen subtrees and a cycle guard add 389.
// Raised to 22,300 (measured 22264): the shared capture's coded refusal of JSON.stringify on a captured value add 386.
// Raised to 22,600 (measured 22533): the shared capture's coded refusal of an argument handed to an aggregate of a captured value add 269.
// Raised to 24,500 (measured 24466): the shared capture's coded refusal of an array method called on a member, with the query spelling it names add 1933.
// Raised to 24,900 (measured 24836): the shared capture's refusal to coerce a method read without its call add 391.
// Raised to 27,200 (measured 27164): the shared capture's coded refusal of every array and string method on a member, and the predicate a to-many relation's array method needs, add 2328.
// Raised to 27,900 (measured 27811): the shared capture's reading of an index off a relation as a hop for in() and all() add 647.
// Raised to 28,400 (measured 28392): core's deepFreeze freezing past 256 levels on its own frames, which every pen shares (object 522) add 522.
// Raised to 28,800 (measured 28784): the captured expression's coded refusal of a member read off a method read without its call, which every pen shares (expression 392) add 392.
// Raised to 29,000 (measured 28913): a method read's own function members refused as a member read off it is, with call, apply and bind still calling it, which every pen shares (expression 129).
// Raised to 29,100 (measured 29086): the captured expression's instantOf and wallClock, which every pen shares (expression 107).
// Raised to 29,400 (measured 29388): the shared capture's coded refusal of a cyclic value, which every pen shares (expression 301).
if (jsltBytes > 29400)
  throw new Error(`The JSLT pen bundle grew to ${jsltBytes} bytes.`);
const chainJsltLeak = Object.entries(chainInputs)
  .filter(([file, info]) => file.includes('packages/linq/src/jslt/') && info.bytesInOutput > 0);
if (chainJsltLeak.length > 0)
  throw new Error(`The chain pulled the JSLT pen into the bundle: ${chainJsltLeak.map(([file]) => file).join(', ')}`);
const schemaJsltLeak = Object.entries(schemaInputs)
  .filter(([file, info]) => file.includes('packages/linq/src/jslt/') && info.bytesInOutput > 0);
if (schemaJsltLeak.length > 0)
  throw new Error(`The schema pen pulled the JSLT pen into the bundle: ${schemaJsltLeak.map(([file]) => file).join(', ')}`);

console.log(`Tree-shaking smoke test passed (${jsltBytes} byte JSLT-pen bundle; no chain module, no schema module beyond brand.js, no engine; the chain and the schema pen carry no jslt module).`);

// The migration pen (`@jarenjs/linq/migration`) writes migration documents
// whose transforms are bodies (the JSLT pen's capture) and whose identity
// is the store's shape hash — so it carries `expression.js`, the body
// module, `@jarenjs/json`'s canonicalizer and `@jarenjs/core`'s hash by
// construction, and nothing else: no chain module, no query engine, no
// validator, no store, no schema or model module. The chain and the
// schema pen carry nothing from `migration/` in return.
const migrationResult = await build({
  stdin: {
    contents: "import { defineMigration } from '@jarenjs/linq/migration'; export const M = defineMigration({ id: 'm', from: { $model: '0.1', entities: {} }, to: { $model: '0.1', entities: {} } }).ddl('SELECT 1').document;",
    resolveDir: process.cwd(),
    sourcefile: 'migration-pen-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});

const migrationBytes = migrationResult.outputFiles[0].contents.length;
linqBundles.set('migration', migrationBytes);
const migrationInputs = Object.values(migrationResult.metafile.outputs)[0].inputs;
const migrationChainLeak = Object.entries(migrationInputs)
  .filter(([file, info]) => /packages\/linq\/src\/(sequence|document|async|concurrency|provider|sources|schema-of)\.js$/.test(file)
    && info.bytesInOutput > 0);
if (migrationChainLeak.length > 0)
  throw new Error(`The migration pen pulled chain modules into the bundle: ${migrationChainLeak.map(([file]) => file).join(', ')}`);
const migrationPenLeak = Object.entries(migrationInputs)
  .filter(([file, info]) => /packages\/linq\/src\/(schema|model)\//.test(file) && info.bytesInOutput > 0);
if (migrationPenLeak.length > 0)
  throw new Error(`The migration pen pulled the schema or model pen into the bundle: ${migrationPenLeak.map(([file]) => file).join(', ')}`);
const migrationEngineLeak = Object.entries(migrationInputs)
  .filter(([file, info]) => (/packages\/(validate|emit|db|formats|refs)\//.test(file)
    // errors.js is the package's error classes and fixed bounds, no engine:
    // canonical.js reads its data depth ceiling from there
    || (file.includes('packages/json/') && !/packages\/json\/src\/(canonical|pointer|errors)\.js$/.test(file)))
    && info.bytesInOutput > 0);
if (migrationEngineLeak.length > 0)
  throw new Error(`The migration pen pulled an engine or the store into the bundle: ${migrationEngineLeak.map(([file]) => file).join(', ')}`);
// Raised to 25,000 with the schema and model pens, and for the same
// reason: the capture's hop machinery gained the second link a
// many-to-many relation lowers through, and every pen carries it.
// Raised to 26,000 with the host step: `.host(run, version)` and its
// checks ride in the pen, and the document snapshot every pen shares
// copies by an explicit stack (a grouping nested thousands deep by hand no
// longer overflows it). Measured 25601.
// Raised to 27,200 (measured 26807): the shared capture's faithful
// recording (740) and the migration pen's own refusals (136).
// Raised to 27,600 (measured 27586): the shared capture refuses a callback that reads its argument and answers a plain boolean (511) and explains the destructuring read it names (268).
// Raised to 27,700 (measured 27614): caller JSON copied at the pen boundary add 28.
// Raised to 28,100 (measured 28005): core's deepFreeze, which every pen shares, freezing beneath an already frozen root with a memo of whole frozen subtrees and a cycle guard add 391.
// Raised to 28,400 (measured 28391): the shared capture's coded refusal of JSON.stringify on a captured value add 386.
// Raised to 28,700 (measured 28660): the shared capture's coded refusal of an argument handed to an aggregate of a captured value add 269.
// Raised to 30,600 (measured 30598): the shared capture's coded refusal of an array method called on a member, with the query spelling it names add 1938.
// Raised to 31,000 (measured 30970): the shared capture's refusal to coerce a method read without its call add 392.
// Raised to 33,400 (measured 33304): the shared capture's coded refusal of every array and string method on a member, and the predicate a to-many relation's array method needs, add 2334.
// Raised to 34,000 (measured 33951): the shared capture's reading of an index off a relation as a hop for in() and all() add 647.
// Raised to 34,100 (measured 34044): the canonical form's data depth bound add 93.
// Raised to 34,700 (measured 34613): the coded canonicalization refusals (510) and core's shared-value helpers add 536.
// Raised to 35,100 (measured 35055): the canonical writer's coded refusal of a text past the host's longest string, with the core check that tells it from a stack overflow, add 373.
// Raised to 35,600 (measured 35577): core's deepFreeze freezing past 256 levels on its own frames, which every pen shares (object 522) add 522.
// Raised to 36,000 (measured 35969): the captured expression's coded refusal of a member read off a method read without its call, which every pen shares (expression 392) add 392.
// Raised to 36,200 (measured 36098): a method read's own function members refused as a member read off it is, with call, apply and bind still calling it, which every pen shares (expression 129).
// Raised to 36,300 (measured 36271): the captured expression's instantOf and wallClock, which every pen shares (expression 107).
// Raised to 36,700 (measured 36643): the string helpers' named refusal of a non-string, which every pen shares (string 372).
// Raised to 37,000 (measured 36945): the shared capture's coded refusal of a cyclic value, which every pen shares (expression 301).
if (migrationBytes > 37000)
  throw new Error(`The migration pen bundle grew to ${migrationBytes} bytes.`);
const chainMigrationLeak = Object.entries(chainInputs)
  .filter(([file, info]) => file.includes('packages/linq/src/migration/') && info.bytesInOutput > 0);
if (chainMigrationLeak.length > 0)
  throw new Error(`The chain pulled the migration pen into the bundle: ${chainMigrationLeak.map(([file]) => file).join(', ')}`);
const schemaMigrationLeak = Object.entries(schemaInputs)
  .filter(([file, info]) => file.includes('packages/linq/src/migration/') && info.bytesInOutput > 0);
if (schemaMigrationLeak.length > 0)
  throw new Error(`The schema pen pulled the migration pen into the bundle: ${schemaMigrationLeak.map(([file]) => file).join(', ')}`);

console.log(`Tree-shaking smoke test passed (${migrationBytes} byte migration-pen bundle; no chain module, no schema/model module, no engine beyond the canonicalizer and its pointer encoder; the chain and the schema pen carry no migration module).`);

// The client (`@jarenjs/linq/db`) is the package's one runtime edge: it
// carries the store, the validator and the formats — its optional peers —
// beside the chain, by construction, and that price is published (the
// figure below is what docs/CONSUMING.md states, held equal here so the
// number can go stale only by failing this gate). It carries no other
// pen: not the contract, flow, app or forms pens, nor emit or refs.
const clientResult = await build({
  stdin: {
    contents: "import { open } from '@jarenjs/linq/db'; export const opening = open({ $model: '0.1', entities: {} }, { driver: { open: () => null } });",
    resolveDir: process.cwd(),
    sourcefile: 'client-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});

const clientBytes = clientResult.outputFiles[0].contents.length;
linqBundles.set('db', clientBytes);
const clientInputs = Object.values(clientResult.metafile.outputs)[0].inputs;
const clientPenLeak = Object.entries(clientInputs)
  .filter(([file, info]) => /packages\/linq\/src\/(contract|flow|app|forms)\//.test(file) && info.bytesInOutput > 0);
if (clientPenLeak.length > 0)
  throw new Error(`The client pulled another pen into the bundle: ${clientPenLeak.map(([file]) => file).join(', ')}`);
const clientEngineLeak = Object.entries(clientInputs)
  .filter(([file, info]) => /packages\/(contract|flow|app|forms|emit|refs)\//.test(file) && info.bytesInOutput > 0);
if (clientEngineLeak.length > 0)
  throw new Error(`The client pulled an unrelated package into the bundle: ${clientEngineLeak.map(([file]) => file).join(', ')}`);
// The calendar kernel runs only behind the seam a host installs
// (`@jarenjs/db/temporals`): a store client carries the seam's brand, its
// option checks, the refusal of a declaration met without it and the
// seam's call sites, never the declaration's reading, keys, CHECK or read-back.
const clientCalendarLeak = Object.entries(clientInputs)
  .filter(([file, info]) => /packages\/db\/src\/(temporal|temporals)\.js$/.test(file) && info.bytesInOutput > 0);
if (clientCalendarLeak.length > 0)
  throw new Error(`The client pulled the calendar kernel into the bundle: ${clientCalendarLeak.map(([file]) => file).join(', ')}`);
const clientEdge = ['db', 'validate', 'formats'].filter((name) => Object.entries(clientInputs)
  .some(([file, info]) => file.includes(`packages/${name}/`) && info.bytesInOutput > 0));
if (clientEdge.length !== 3)
  throw new Error(`The client bundle is missing one of its peers: carried ${clientEdge.join(', ') || 'none'}`);
const asyncLiveLeak = Object.entries(clientInputs).filter(([file, info]) =>
  /packages\/db\/src\/(async-live|live-executor|snapshot)\.js$/.test(file) && info.bytesInOutput > 0);
if (asyncLiveLeak.length)
  throw new Error(`The ordinary client retained optional async maintenance: ${asyncLiveLeak.map(([file]) => file).join(', ')}`);
// Measured 757116 bytes. The closed open options and scope input had already
// taken the client to 739445 without a re-measure of this ceiling (737500);
// whole-transaction retry, the hold limit, one connection-loss rule, the
// Store-bound relational engine with its write rules, and the statement
// finalization under its bounded cache add 17671 more. The optional scheduler
// and evaluator stay outside this closure, checked above. This structural
// allowance does not change application RSS, work or deadline budgets.
// Measured 778772 bytes since: the isolation floor and the owner lease with
// its second check at the gate, the atomic patch with its preconditions and
// all(), keyset pages over column-mapped tables, bound membership lists,
// and migration host steps with atomic runs and the per-link foreign-key
// baseline add 21656. Measured 789872 bytes since: the query engine's
// English message catalog, which the store's evaluator carries, adds 10916.
// Measured 810232 bytes since (789909 at the last release): the engine's
// numbers as text, quantities and exact rounding, which the evaluator
// carries too, add 20323 (the parts the chain bundle's ceiling itemizes).
// Measured 812570 bytes since: parallel root reads — the read gate, the
// cursor that holds one read across its pulls, and the connection's shared
// admission — add 2338. Measured 813018 since: F&O's minimum-size
// adjustments and exponent scaling, the rules for reading a quantity out of
// text, and the cursor's owner check before each pull add 448. Measured
// 833547 since: database rules — the trigger programs the store verifies at
// open field by field, the change test, keyed existence probes and
// increments, and the narrowed physical update — add 9633; several sessions
// per Store — the session router, a transaction context per call, the
// statement that resolves its session at each execution and capture's state
// per transaction — and store rules judged at their own statements, against
// the row as it was and as it is stored, add 10896. Measured 835467 since: a
// transaction's operations taking turns, the owner's slots given back after
// an inline call, a cursor cut short by close refusing its next pull, the
// locked row a store rule judges, a numeric key's text that names no row,
// and the engine's exact quantity conversion (826, the chain's) add 1920.
// Measured 855906 once the store core and the query engine were hardened:
// the tracker's rollback restore, iterative save and key handling add 5257,
// the query engine (closed option bags, the exactness guard with its
// fallback, ordering by declared type) 3007 and the planner 1109 and
// emitter 707, the DDL planner (own relation names, identifier limit, key
// column types) 2105, the entity writer's key checks 1261, rule refusals
// 804, the error table 762, the model normalizer 618, the store 520, jobs
// 384, option vocabularies 269 and JSON patch options 456, and the pens'
// shared capture and closed option bags 1589.
// Measured 894190 since: live maintenance — collection offset windows (476),
// group returns with exact integer sums (219), groupBy emissions (448), flat
// indexed self joins (512), the defects found hunting those strategies (999)
// and the re-run of every live registration on a profiled store with
// whole-collection root reads (2036) — adds 4690; backups — the page-by-page
// Bun copy with progress, abort and safe publication (572), the
// page-identical snapshot (67) and the refusal of targets that alias the live
// database with bounded copies (888) — add 1527; the one row-predicate module
// that lowers rule and index conditions (3255), entity indexes — composite,
// unique and partial (9864) — with their conditions migrated and read back
// (6447), and database rules installed on store-owned tables and verified at
// open (3491) add 23057; journal capture of the rows foreign-key actions
// change (3401), replication of cascading and set-null relations in a safe
// replay order (2518) and the create whose membership the database refuses
// (48), less the referencing read through the cursor (23), add 5944; the
// interval index join with lazily built probes (2043), the refusal of a
// callback that reads its argument with its explanation (514 and 209) and
// compiled query caches keyed by member order (341) add 3107; the log and
// lease statements released after each use take 41 away.
// Measured 925082 since: declared intervals — the vocabulary, the store's
// check, the CHECK on both engines with its PostgreSQL read-back and the exact
// plan (9698), their migration and introspection (1832) and the seek bounded
// on both sides by a maximum duration (245) — add 11775; verified physical
// indexes at every open, existence probes keyed by a unique index and bounded
// integer arithmetic (7263), the application's own index spelling compared by
// tokens and a member that shadows a column refused (1610) add 8873; the
// regrouped disjunction (789), the PostgreSQL typed extraction (305), the
// predicate term bound (1438) and the wrong answers a planner hunt fixed with
// the join refinements it counts (1269) add 3801; the row-value keyset with
// PostgreSQL's physical keyset (1049), a SQLite uuid paged by the text its
// table stores (693) and the defects a keyset hunt fixed (1208) add 2950;
// duplicate keys classified by the key's own constraint (1507); the labelled
// PostgreSQL row estimate (611); PostgreSQL entity migrations — key allocation,
// column and document moves, rebuild casts (694); and statement slots given
// back by job pages, maintenance, trusted statements at the end of their
// transaction and the process host (681).
// Measured 944041 since: floating temporal-bucket sums kept in the engine
// (266); correlated navigation hops in predicates, counts and projections
// (about 6200), typed path comparisons across JSON families with a literal
// $get and the PostgreSQL digit-name guard (about 3400) and groups ordered by
// an integer sum or average (about 700) add 10272 together; join edges limited
// to pairs both engines agree on, grouped joins of entity roots and a row
// identity no member name shadows (2280); windows and counts over constructors
// of total operators (2111); distinct over compound, other-ordered and entity
// projections with group keys read as doubles (3187); and the defects a
// planner hunt fixed (843).
// Raised to 944,200 (measured 944196): the chain's per-run bindings and copied caller JSON, less the planner's single scalar-type table add 155.
// Raised to 948,800 (measured 948704): the store's checked close and worker options, null accepted as no options, refused non-object entity writes and the closed option sets of maintenance, changes, replication, jobs and introspection (2664), the JSON engine's date range and prototype-named members (964) and core's deepFreeze (about 390) add 4508.
// Raised to 950,200 (measured 950165): the same core helpers the store and the engine carry add 1461.
// Raised to 950,500 (measured 950448): the minimum and maximum applied beside a
// numeric exclusive bound, shared by the engine's validator, add 283.
// Raised to 952,800 (measured 952715): relation names read as own members in the db client, misspelt durable and graph options refused (about 1600), and native buckets that count rows without a reading, event-time refusals and a read-only capture record shared by live views (about 700) add 2267.
// Raised to 954,500 (measured 954485): the store's closed options, relation drops beside renames and derived foreign keys (about 1340), and the engine's group-key identity for bigints and undefined members (about 300) add 1770.
// Raised to 955,100 (measured 955085): core's occupied-bucket resample walk, nearest-rank quantiles and the WKT writer's validation add 600.
// Raised to 955,400 (measured 955324): the claim that dead-letters a job whose lease expired past its attempt bound adds 345.
// Raised to 955,600 (measured 955583): SQLite's extremes and projections read
// large integer-valued doubles back as doubles (add 259).
// Raised to 957,100 (measured 957081): the shared capture's coded refusal of JSON.stringify on a captured value (386), the native temporal bucket kept in the engine over a nullable reading and the I-Regexp compile check the validator carries add 1498.
// Raised to 958,200 (measured 958119): an entity comparison of two null-policy columns sent to the engine and the cycle-safe table-first creation order add 1038.
// Raised to 959,000 (measured 958898): the fold that writes the document expression once per column and the validator's per-subtree location scan add 779.
// Raised to 960,400 (measured 960363): the untyped column of an indexed union member, the adoption of a column an earlier store typed and the rebuild a changed union plans add 1465.
// Raised to 961,600 (measured 961595): the profile's predicate on point reads, the keyset load's per-call continuation binding and the term weights of external comparisons add 1232.
// Raised to 963,200 (measured 963128): the guarded reads of an open-container index path, the step kinds a migration compares and the null-counting grouped fold add 1533.
// Raised to 964,100 (measured 964083): the codec agreement check of a model, the text-encoding check at open and the bounded ledger sweep add 955.
// Raised to 964,800 (measured 964759): the retype's value-survival check and the resample fill's bucket budget add 676.
// Raised to 967,500 (measured 967476): the live view's exact-sum check and tie position, the range join's bounds check and the shared capture's coded refusal of an argument handed to an aggregate of a captured value add 2717.
// Raised to 970,200 (measured 970113): the validator's propertyDependencies keyword and its draft gate, and the live groups keyed by the engine's group-key identity add 2637.
// Raised to 971,400 (measured 971321): the relative pointer's bhutton-00 index manipulation and its dialect check add 1208.
// Raised to 974,400 (measured 974332): the shared capture's coded refusal of an array method called on a member, with the query spelling it names, and live()'s check of a chain's source add 3011.
// Raised to 975,400 (measured 975301): the table-driven catalog scanner and the Sequence aggregates' refusal of an argument they never read add 969.
// Raised to 976,000 (measured 975939): the remaining Sequence members' refusal of a predicate, selector or default they never read add 638.
// Raised to 977,300 (measured 977222): every Sequence member's refusal of an argument it never reads, read from one table add 1283.
// Raised to 977,800 (measured 977778): a handle's execute, query and explain taking a chain, and from()'s refusal of a trailing argument add 575.
// Raised to 978,700 (measured 978646): the shared capture's refusal to coerce a method read without its call, and the validator's relative pointer dialect option add 868.
// Raised to 981,000 (measured 980988): the shared capture's coded refusal of every array and string method on a member, and the predicate a to-many relation's array method needs, add 2342.
// Raised to 981,100 (measured 981042): a handle's check of the source a chain was built over add 54.
// Raised to 982,700 (measured 982682): the database a store reads, named in its views' source, and the store's coded refusal of a chain where it takes a document add 1640.
// Raised to 984,600 (measured 984578): the shared capture's reading of an index off a relation as a hop, the handle's refusal of rows it cannot count and the store's refusal of a document it cannot read add 1896.
// Raised to 993,000 (measured 992989): the store's refusal of a non-JSON compared external, epoch-key binding on every key path, the judging of rows a foreign-key action changes, and the double comparison and rounded-read refusal of an integer past 2^53 add 8411.
// Raised to 1,002,600 (measured 1002519): the store profile as a floor on every read, the engine's evaluation order after a raising conjunct, live replace records for a row stored again, the rebuild's String() spelling, and the stored-key capture, scaled-integer and explain refusals add 9530.
// Raised to 1,005,100 (measured 1005049): PostgreSQL's out-of-range literal and negated-list spellings, the layout-condition read-back, the worker-hosted Bun backup and the opt-in column upgrade add 2530.
// Raised to 1,016,900 (measured 1016809): the join table's query root, bracket member paths, one external-admission rule on every surface, replace records for a row a save or a membership stores again, the bind diversion of strings the database would not receive as written, the raising cursor, the blank-tolerant retype and the number-first union read-back add 11760.
// Raised to 1,020,400 (measured 1020349): a join table's rows bounded by each side's profile predicate, the refusal of keys and texts the database would store as another value, the engine fold over a non-UTF-8 file and the shared-cache source add 3540.
// Raised to 1,033,400 (measured 1033301): the store's refusal of a non-JSON external through filters and operators, a wide predicate external compared by its digits, the join table's second-key index and its upgrade, the many-to-many count and existence in one statement, the validator's every-keyword collection, draft keyword gates and resolved bounds, the single-pass unevaluated log and core's located cycle refusal add 12952.
// Raised to 1,044,600 (measured 1044563): the chain's geometry, keying and descent cycle refusals (8033), the validator's reference targets under their own draft and its coded unresolvable, dynamic and malformed references (2834), and the digit-name guard and point-read key spelling add 11262.
// Raised to 1,051,400 (measured 1051361): the chain's shared-value equality, keys and malformed-geometry answers (3828), the validator's narrowing answer, draft-scoped recursive references, exact anchors and pointer fragments and its coded identifier and reference refusals (2037), and the coded canonicalization refusals (510) add 6798.
// Raised to 1,056,300 (measured 1056236): the chain's shared number syntax, key bound and geometry reading (1317), and the validator's per-draft reference siblings in the normalizer, the JSON-text coercion, the identifier conflict check and its coded refusals (3262) add 4875.
// Raised to 1,058,400 (measured 1058342): the chain's value equality and ordering, join keys and geometry answers (1417), the store's date refusal by its true reason (398), the normalizer's single reading of reference whitespace (168) and the live rows' engine comparison (115) add 2106.
// Raised to 1,058,700 (measured 1058619): the PostgreSQL layout index's expression key read back through the relational grammar add 486.
// Raised to 1,067,600 (measured 1067514): the per-kind union and unique indexes with the boolean key that keeps true apart from 1 (ddl 3983) and their read-back (introspect 2076), the validator's exact dialect and vocabulary matching (1942), and the native grouping and seek plans (790) add 8895.
// Raised to 1,081,000 (measured 1080970): the validator's compile-time keyword value shapes read from the draft meta-schemas (keyword-values 5392) and its coded refusals, and the per-kind unique keys on both engines with decoded member names and typed-column kinds (ddl, introspect, sqlite dialect 6894) add 13456.
// Raised to 1,092,700 (measured 1092604): entity expression indexes planned, verified at open and read back (ddl, model, introspect, expression), integers past 2^53 read and compared by the doubles that round to them on every engine and host (double-interval, emit, query, dialects), windows and counts over concatenation and arithmetic (plan), the probe that keeps an unbounded integer order on its index and the coded refusals the hunts added add 13757; the keyword-value shape table saves 2123.
// Raised to 1,099,500 (measured 1099452): literals, lists, member pairs, joins and integer orderings compared and ordered as the engine's doubles (emit, plan, query, double-interval), the query engine's new string and error operators, and one identifier reading for every compile site (validate traverse, index, normalize) add 6848.
// Raised to 1,105,000 (measured 1104967): the validator's vocabularies read per place from the dialect governing it, one resource index for every reader of a schema, the identifier read without a pointer fragment and the normalizer's check of a default against a closed place (validate 3733), and PostgreSQL's NaN check on number columns, an untyped member's jsonb range and a key's order read from its index (db 1755) add 5515.
// Raised to 1,106,000 (measured 1105968): a database rule's probes of another table on a store-owned layout, with their codec and missing-value checks (invariants 449, invariant-sql 29, row-predicate 18), and one read of a PostgreSQL namespace's rule programs per open (physical 432, store 49, ddl 24) add 1001.
// Raised to 1,107,700 (measured 1107602): the validator's refusal of a required vocabulary it does not implement, one reading of a dialect's vocabularies for the validator and the schema readers, and the normalizer's check of each default against the schemas it meets (schema-keywords 774, normalize 406, errors 374, index 76) add 1634.
// Raised to 1,110,700 (measured 1110695): deep equality and freezing at any depth on their own frames (core object 2176), and the validator's coded refusal of a schema nested past maxSchemaDepth, with the walks that reach it before the host stack does (validate index 431, errors 282, traverse 204) add 3093.
// Raised to 1,117,100 (measured 1117079): the store's refusal of a non-JSON external the call's externals alone pick through a conditional, a computed operand, $entries, a nested phrase or a constructor path, decided by the engine before any statement (query 6384) add 6384.
// Raised to 1,118,300 (measured 1118262): the validator's exact multipleOf on the decimals both spell, a reference chain's end read at its own place, and a target below a keyword no draft defines read under the nearest $schema on the way (validate index 569, number 522, traverse 55, tools 23, schema-keywords 14) add 1183.
// Raised to 1,119,900 (measured 1119876): a window over a declared root closed as a FLWOR with a one-item projection folded inside it (document 1036), the async cursor's FLWOR over an untouched root (async 185) and the captured expression's coded refusal of a member read off a method read (expression 393) add 1614.
// Raised to 1,121,000 (measured 1120990): an open's one catalog read for every physical layout, verified under a read and written under the bracket only to create or before a refusal (store 581, introspect 533) add 1114.
// Raised to 1,122,300 (measured 1122279): the relational builder's n-ary AND/OR and its coded refusal of a third operand elsewhere, the escaped LIKE and the portable contains (relational 1281, sqlite-relational 8) add 1289.
// Raised to 1,123,000 (measured 1122646): the worker's settlement retried while the store's gate is held, and a renewal that hands its lease over inside its gated call (jobs 507), less the normalizer the model's reference reading no longer brings (normalize 134), minifier renames elsewhere net 59, add 432.
// Raised to 1,124,600 (measured 1124594): a root cursor's turn for the event loop — the option's validation and by-name refusal (options 888), the paced admission and the one serializer (cursor 446), the cursor option sets and the synchronous twin's refusal (query 326), the root call sites and the transaction view's refusal (store 183), iterate's read by policy (relational 179) and the job page's member (jobs 90) — less minifier renames elsewhere net 164, add 1948.
// Raised to 1,125,500 (measured 1125414): a database rule's existence probe keyed by any index its open verifies — a target's indexes, unique and not, merged with its foreign-key columns, and the refusal naming the members an index must cover (invariants 820), add 820.
// Raised to 1,125,800 (measured 1125750): a store rule's existence probe locking the row it finds — the lock chosen by whether it compares key columns only, and the dialect's two row-lock spellings (invariants 186, dialect 94, entity 56), add 336.
// Raised to 1,127,200 (measured 1127121): a database rule's installed programs recognized by the release whose text they hold and reported at open (physical 623, store 191, ddl 150, program-spellings 103), and a probe that locks the row it finds only where that row lets the write pass, a database rule's program and a store rule's alike (invariants 156, invariant-sql 120, row-predicate 14, entity 14), add 1371.
// Raised to 1,128,300 (measured 1128281): core's cloneJson copying past 256 levels on its own frames and refusing a cycle (object 629), and the validator's reference bound weighing the levels between a reference and the schema enclosing it, with the resource index on its own stack (index 208, references 176, errors 105, schema 67), less minifier renames elsewhere net 25, add 1160.
// Raised to 1,129,200 (measured 1129169): the validator keeping the pointer parses of one compile, resolving a `$ref`-only item tentatively, and reading a `%` escape only where one is written (traverse 559), its dialect URI readings kept (schema-keywords 225), the compile run with its parses kept (index 71), and the `$data` pass skipped where no schema holds one (dollar-data 33), add 888.
// Raised to 1,132,100 (measured 1132003): the validator's resolved reference called directly and counting its own depth, and a collecting validation answering a member a reference met before while `oneOf`/`anyOf` branches are tried, with no clock read per fault (index 803, combine 149, errors 91), a lone `type` name, bound or `multipleOf` tested in one closure (number 788, schema 599, tools 394) and a tuple's positions called directly (array 5), with minifier renames elsewhere net 5, add 2834.
// Raised to 1,132,300 (measured 1132234): the validator building a document with an `$id` once and naming that object under its URI without the empty fragment (index 226), and the type message's article read from the type's first letter (messages 5), add 231.
// Raised to 1,132,700 (measured 1132630): multipleOf's exact route read on a value's printed digits with the step's factors of 2 and 5 counted once (decimal 358), and the regex format's literal reading split out so a string not written as a literal compiles once (string 38), add 396.
// Raised to 1,133,600 (measured 1133509): a tuple of boolean and type-only positions tested by code with no call per element (array 643), and uniqueItems comparing an array of up to 8 items pairwise with no Set, its deep compare skipping the leaf tests for two objects (object 236), add 879.
// Raised to 1,135,200 (measured 1135134): a leading object or array type tested by its keyword group, type-only members and items tested by code, and properties beside additionalProperties walked in one closure (object 1,092, tools 644, array 265, schema -392, minifier shifts elsewhere 16), add 1625.
// Raised to 1,135,500 (measured 1135408): a collection statement's SQL built on its first prepare only, with nine builders kept per collection and two shared statement-metadata objects (store 267), and the transaction view built as one frozen literal instead of a descriptor map (store 7), add 274.
// Raised to 1,135,800 (measured 1135731): every transaction view of a store sharing one hidden class — its lazy members read through getters the store builds once, over a state slot on the view, where a getter of its own per view kept each finished transaction in the old generation until a full collection (store 323), add 323.
// Raised to 1,135,900 (measured 1135848): a job worker's start() refused while its stop() runs — the stopping flag, its refusal message and the stop body moved behind it (jobs 117).
// Raised to 1,136,300 (measured 1136224): a settling call idempotent over its own attempt's row only in the state it writes — the three verbs' state lists, the refusal naming what the lease left, and a worker recording an attempt its own cancellation took as cancelled (jobs 376).
// Raised to 1,136,500 (measured 1136432): a method read's own function members refused as a member read off it is, with call, apply and bind still calling it, which every pen shares (expression 129), and sql.call's options checked so none replaces the call's own members (relational 79).
// Raised to 1,136,900 (measured 1136831): an array element holding undefined read as present, so no type, enum or combinator passes it as absent — the walks' flagged call for such an element (tools 118, array 110, unevaluated 45) and the type, $query, allOf/anyOf/not and enum guards reading the flag (query-keyword 53, schema 38, combine 28, enum 10), add 402.
// Raised to 1,137,300 (measured 1137200): a lone uniqueItems tested in one closure with its array-class test (array 206), a leading type 'string' tested by the string keywords' own test (string 146, schema 111), add 463.
// Raised to 1,137,800 (measured 1137719): a member held as jsonb on PostgreSQL read with a JSON null as SQL NULL, and the earlier read a table holds accepted at open (ddl 519).
// Raised to 1,138,900 (measured 1138791): a member PostgreSQL holds as jsonb read back from the indexes beside it as a union that lists a container first (an array where a path read unguarded steps into it by an index), its loss row saying what was derived, and no container kind read beside an index that is not unique (introspect 1072).
// Raised to 1,139,800 (measured 1139726): a numeric key column marked at open, so a literal, a list and an external list compare with it by the interval of decimals that round to its double (store 736, plan 114, ddl 53, model 38, emit 37), add 935.
// Raised to 1,140,900 (measured 1140802): a number column's CHECKs read at open as the guards they hold it to, and introspect() naming each number column no CHECK keeps from a NaN with the statement that adds one (introspect 658, check-read 317, physical 81, dialect 20), add 1076.
// Raised to 1,141,100 (measured 1141081): the text an errorMessage spec wrote kept through localizeErrors, its status on toJSON, and marked under messages: false with its render deferred, plus the app state check's message entry (messages 279).
// Raised to 1,141,900 (measured 1141836): semanticKey's memo of a wholly frozen tree and utf8ByteLength's refusal of a non-string (object 395, string 360) add 755.
// Raised to 1,142,000 (measured 1141969): the same unknown-operator hint (normalize 133).
// Raised to 1,143,300 (measured 1143252): recurring job schedules' engine seam — the four root calls and their JD0016 refusal (jobs 683), the open option's check and wiring (store 146), the JD0016 message (errors 165), the seam brand (job-schedules 81) and the engine table name (engine-metadata 29), with minifier renames elsewhere net 179 — the calendar itself stays in @jarenjs/db/schedules, add 1283.
// Raised to 1,143,500 (measured 1143393): a bare collection root's count planned as the native COUNT(*) its explain reports (plan 141).
// Raised to 1,144,600 (measured 1144552): the validator's string length unit (grapheme, code point or UTF-16 unit) chosen by one option (string ~566, index 273, schema 214, tools 111).
// Raised to 1,145,400 (measured 1145314): introspect()'s triggers option, which reads application triggers back as rules only through the reader @jarenjs/db/trigger-rules passes — the option's check, each trigger row, foreign key and join table handed to the reader, the trigger-rule code and the reason naming the option (introspect 762).
// Raised to 1,146,800 (measured 1146735): a numeric key's write-boundary CHECK, read at open as the store's own so every pair, ordering, include and continuation compares the key exactly (store 529, ddl 506, emit 149, introspect 114, dialect 71, plan 39, model 13).
// Raised to 1,146,900 (measured 1146888): a hop's existence test refines its equality correlation by an order or inequality between two columns of one non-null family (plan 147, emit 6).
// Raised to 1,149,400 (measured 1149355): `$date-format`'s zone operand and its refusals as catalog messages (operators 1681, messages 607, normalize 97, expression 66, civil 16).
// Raised to 1,151,400 (measured 1151307): handle records built on first read and a model prepared once accepted by the open (open 1158, store 820).
// Raised to 1,168,800 (measured 1168749): calendar members on collections and entities the store refuses, keys and compares alike on SQLite and PostgreSQL, behind their seams, with an entity load or page answered with operators (ddl 2067, plan 1990, introspect 1480, model 1462, store 1447, entity 911, query 788, temporal-seam 81 and 685 across dialect, errors, emit, tracker, udf, residual, derive, invariants and sqlite), the zone provider carried through the client (provider 989, runtime 459, open 210, handle 91), $instant and $wall with their messages (messages 803, operators 573, normalize 286, calendar-seam 52), unit factors held exactly (convert 1396), a worker's schedule tick (jobs 1072) and a swap over a unique calendar member ordered in replay (replication 230, logical-rows 54).
// Raised to 1,182,300 (measured 1182166): the validator's one reading per value — a compile that reads only the held schemas it reaches, walking a place no registration read when a reference names it (traverse ~3,000, index ~350), held documents named one way with the URL query in the key (index, traverse ~2,580), every compile refusal's place one pointer spelling (~2,000), the coded host-stack refusal with the reference count restored after a throw (walk 288, errors 342), NaN no number and arrays by Array.isArray with one required reader (object ~1,400, tools 83, unevaluated 33), one symmetric deep equality for const, enum and uniqueItems (object ~1,900), one location rule for failures (~515), and a message value holding a bigint wrapper rendered (message 136).
// Raised to 1,183,900 (measured 1183788): a collecting validation keeps each distinct error once, in the order it first met it (index 1622).
// Raised to 1,188,200 (measured 1188151): a row-decided pick of a Date, Map or bigint external refused at the row and each $seq position mapped to its operand (query 2136, model 205, residual 79, the query engine's compare guard ~650), and PostgreSQL keys read by their named CHECK with foreign CHECKs reported (introspect 718, ddl 307, plan 84, dialect 64, emit 42).
// Raised to 1,192,600 (measured 1192523): a collection's conditional index read back with the indexes beside it and the store's own rule programs read back (introspect 1985), a physical layout's trigger compared formatting aside with the repair route named (physical 142, ddl 79), a bare collection root's first item, element and existence planned as the scan's LIMIT and a one-row probe, and PostgreSQL's external and external-list comparisons bound as numeric edges beside whether the list holds each kind (emit 1257, plan 615, query 245, live 102, store 62).
// Raised to 1,198,900 (measured 1198896): one shared catalog read per namespace at open and in a migration's validation (sqlite-catalog 1610, namespace-catalog 1379, store 274, migrate 166, sqlite 75, physical-transform 14, net of ddl 103 and introspect 11), the job tables and the change log read before any bracket with a lock failure answered busy (jobs 559, capture 286, dialects/jobs 63), linq transaction records built on first read (open 314), and a page over an earlier release's re-keyed key carrying its digits, a windowed count and a reversal native, and a $ne chain over one column as one list (query 770, plan 574, algebra 536, emit 230, async 109, dialect 26).
// Raised to 1,207,300 (measured 1207266): PostgreSQL indexes keyed in the order a statement reads with the declared double beside a number index, verified and read back (ddl 4118, dialect 132, introspect 6), a rule added to a populated table judging its rows and a probe's lock and row-level-security refusal (invariants 531, invariant-sql 523, entity 416, errors 112, tracker 57, row-predicate 30), and replication ordered by an expression index's key with its tables read before any bracket (replication 1061).
// Raised to 1,210,700 (measured 1210630): an ordering that places the empty key greatest read through the PostgreSQL index in two branches, a keyset page past a value seeking it, and the open's reading of the indexes a table holds plain carried to the statements (emit 1919, query 1353, ddl 308, store 28).
// Raised to 1,211,000 (measured 1210898): the string helpers' named refusal of a non-string (string 175), and a job read that locks its row for a lease-less decision (jobs 93).
// Raised to 1,211,100 (measured 1211077): a reference's recorded units kept for the branches that enter it again, and read only where a recording format writes them (index and combine 179 together; minified alone index 190, combine 10).
// Raised to 1,212,200 (measured 1212115): semanticKey joining a remembered frozen tree (object 655), four more string helpers' named refusal of a non-string (string 303), and the queue's SQLite writes beginning with the writer lock (jobs 80).
// Raised to 1,212,400 (measured 1212310): the entity writes that read first beginning with the writer lock on SQLite (entity, tracker, store 195).
// Raised to 1,212,700 (measured 1212616): core's escapePointerToken, isStringWhiteSpace, compareCodePoints, kebabCase and the case predicates refusing a non-string with a named TypeError (string 306).
// Lowered to 1,209,900 (measured 1209853): an entity's calendar members planned, read back, shaped, written and mapped behind the temporal seam, and one JD0017 refusal for the three doors (ddl -843, model -641, introspect -640, plan -236, store -163, query -121, entity -116, temporal-seam +157, minifier renames elsewhere net -160).
// Raised to 1,210,000 (measured 1209930): a PostgreSQL server out of shared memory refused under a reason of its own, naming the lock-table setting the server's hint names (errors +314).
// Raised to 1,211,200 (measured 1211124): the query's $replace reading a replacement template, capture groups by F&O's rules and a refused template raising its named JQ2001 (operators 1172).
// Raised to 1,211,400 (measured 1211320): PostgreSQL's status and acceptance verifying every table the store owns as the open does (store 196).
// Raised to 1,212,300 (measured 1212244): introspect naming each enum or interval CHECK the store's model does not declare as an unmapped constraint (introspect, store 924).
// Raised to 1,212,500 (measured 1212429): an object walk probing a required name `properties` declares once, where its member is read, and walking the members beside additionalProperties without listing them (object 185).
// Raised to 1,212,800 (measured 1212720): a pure two-position tuple tested without the loop, by the loop's own comparisons, open and closed apart (array 291).
// Raised to 1,212,900 (measured 1212819): the query engine's compiled English default spelling a bare formula reference and its query (messages 99).
// Raised to 1,213,200 (measured 1213124): the shared capture's coded refusal of a cyclic value, which every pen shares (expression 301).
// Raised to 1,215,500 (measured 1215403): a writable open adding a declared non-unique path index to a managed collection in place, verified as the open verifies it, and collection.list (ddl, store, query).
// Raised to 1,216,500 (measured 1216408): an entity's declared non-unique index added at a writable open, and migrate recording a planned link the store already holds as held (store, migrate, ddl 1005).
// Raised to 1,217,000 (measured 1216847): the runtime record's default identifier building a v4 id from getRandomValues where randomUUID is missing, outside a secure context (runtime 439).
// Raised to 1,227,200 (measured 1227178): store namespaces in one SQLite file, every object a model owns named behind its namespace's prefix and read under its logical name above SQL, with the host-held owner and each namespace's own bookkeeping (namespace-sql 4032, engine-metadata 1302, store 1213, owner 636, introspect 589, sqlite 575, ddl 481, model 460, query 107, jobs 103, about 400 across physical, emit, replication, logical-rows, tracker and the dialects), and the validator's query vocabulary behind core's hook (core and index net +49, errors 289, query-hook 189, schema 103, query-keyword -151).
// Raised to 1,227,300 (measured 1227228): the validator saying whether it carries the query vocabulary, which a contract compiled through the core validator reads to refuse a $query at compile (core 50).
// Raised to 1,228,900 (measured 1228889): a probed SQLite window read as one statement that marks whether its probe fired (emit, query, sqlite), an adoption in a store namespace refusing a host step (migrate), and a decimal format's secondary grouping size (461, as in the chain) add 1661.
// Raised to 1,229,900 (measured 1229804): the job counts and sweeps naming the kinds they cover, and a claim and a worker refusing a kind no enqueue accepts (jobs 915).
// Raised to 1,231,500 (measured 1231460): a host-held store following its thread's lease of its id, and a lease's onLost (owner, store 1656).
// Raised to 1,231,700 (measured 1231678): the thread's lease registry kept on globalThis, so a held store of one copy of the package follows a lease store of another, and a lease's release removing only its own entry (owner 232; the held refusal saying the lease's reason first, owner -14).
// Raised to 1,233,400 (measured 1233314): a held store's check: 'lease', reading the lease row before each call on the call's own connection, with its three refusals (owner 1089), and each admission handing that connection over (store, cursor 547).
// Raised to 1,234,600 (measured 1234494): a held store's check: 'lease' on PostgreSQL, reading the schema's owner lock in pg_locks before each call and refusing while no backend, or another, holds it (owner and postgres-locks 1180).
// Raised to 1,235,400 (measured 1235339): store namespaces on PostgreSQL, a relation a statement names as text moved behind the namespace's prefix and a bare one refused, and the dialects a namespace names its tables on (namespace-sql, store, engine-metadata 845).
// Raised to 1,235,600 (measured 1235568): a store namespace on PostgreSQL naming a rule program after its physical table, as an open there does, and moving a schema-qualified object behind its prefix (migrate, namespace-sql, the PostgreSQL dialect) add 229.
// Raised to 1,235,900 (measured 1235851): a store namespace's physical receipt and guarded table step on PostgreSQL read through the dialect's catalog hook (migration-target, table-migration, introspect, migrate), and a physical layout's rows read and transformed on PostgreSQL by code point (physical-transform) add 283.
// Raised to 1,236,100 (measured 1236052): introspection reading the rule program rows PostgreSQL's catalog keeps apart from their triggers for the trigger reader, and applying the member types the store-owned programs it reads back show (introspect 201).
// Raised to 1,236,700 (measured 1236598): an index declaring doubleOrder keying the double of every member that holds numbers alone, not its first member only (ddl 574), and a statement reading such an index's other members as they stand (emit 37); minifier renames elsewhere net -65.
// Raised to 1,237,000 (measured 1236919): an index's doubleOrder judged by each member's own type, number or integer, on a collection and an entity alike, so SQLite opens what PostgreSQL does (ddl 321).
// Raised to 1,239,000 (measured 1238340): a lost PostgreSQL session taken again on the next call, an owner told of the loss at once, and a list over a member of several types seeking each kind's index.
// Raised to 1,240,500 (measured 1239896): a database rule's program asking a refused locking probe again unlocked, a held migration run joining its thread's lease, and definition upgrades planned in a store namespace.
// Raised to 1,245,000 (measured 1244329): an owner lease per store namespace, its exclusion of the database's lease and the reach of a take, and liveLeases.
// Raised to 1,247,000 (measured 1246117): a typed member compared with a value of the other kind read from the document on SQLite, and a mixed list's other kind beside the member's column on PostgreSQL.
// Raised to 1,251,000 (measured 1250346): a member compared at the kind its schema declares on a store that validates, entity operator projections run per fetched row, a table that only gains indexes or triggers planned without a rebuild, namespace table plans refused outside their namespace, a namespace's first link from a model that declares nothing, and a failed transfer naming the target's triggers.
// Raised to 1,253,500 (measured 1252854): a store namespace's relational documents naming its own tables and a unique refusal naming the logical table and columns (relational, store), index conditions compared as SQLite reads them (physical), a refused disposition naming the objects (migrate), and an entity's document member pair compared by each value's kind on a store that validates nothing (plan).
// Raised to 1,255,000 (measured 1254453): an entity's column and document member, or two document members, compared in SQL by each value's family on a store that validates nothing (plan, emit).
// Raised to 1,258,500 (measured 1257884): a store opened with a migration notice reading the fence row at its open, at a transaction's begin and before a busy retry, and refusing once a run raised its epoch (fence 2490, store 465, errors 82; minifier renames elsewhere net +195).
// Raised to 1,261,000 (measured 1260273): a JSON member read and an ASCII case fold spelled alike on SQLite and PostgreSQL (relational, the two dialect vocabularies), a unique index term under a collation PostgreSQL has none of refused at open (physical), and a read by the whole key marked one row (store, entity).
// Raised to 1,275,500 (measured 1275010): two stores of one file on one thread waiting for each other's commit, an owner's lease and the migration notice read at a deferred transaction's first statement, names held to PostgreSQL's 63 bytes (store, thread-writers, ddl, engine-metadata, namespace-sql 6801), an $or of pairs as one membership and a descending page's two branches (emit, algebra, plan 3201), a relational document's numbers, whole-number and lenient JSON reads (relational, sqlite-relational 2312), live queries read again for another process's commits (live, live-poll, live-time 1396), and the refusals these name (errors 930); the rest net +113.
// Raised to 1,277,000 (measured 1276527): a deferred transaction's first statement waiting for another store of the thread that holds the file's write lock, and its refusal naming that store's transactions (store 1367, thread-writers 112, errors 38).
// Raised to 1,292,500 (measured 1291742): on PostgreSQL an index keying a string no schema bounds by its prefix, with the comparisons, windows, pages and extremes that seek it, the keys read back and the duplicate it refuses named (emit 6406, ddl 4393, query 2248, text-prefix 737, errors 391, and about 1040 across invariants, relational, jobs, dialect, store, program-spellings, introspect, model and others).
// Raised to 1,294,200 (measured 1293416): an index held with some of its strings keyed whole and a rule's bounded strings compared by their prefixes, as a model read back plans them (ddl, invariants, emit), and a write that answers a value refused at once beside a transaction of its thread known to hold the file's write lock (store, driver, thread-writers).
if (clientBytes > 1294200)
  throw new Error(`The client bundle grew to ${clientBytes} bytes.`);
console.log(`Tree-shaking smoke test passed (${clientBytes} byte client bundle — the store, the validator and the formats ride as declared; no other pen, no emit/refs).`);

// The contract pen (`@jarenjs/linq/contract`) writes `$contract` 0.1
// documents whose schemas are the schema pen's — so the probe measures
// the two together (a contract without a schema builder is not a
// contract), and the ceiling is that measured pair. What it must NOT
// carry: a chain module, a query engine, a validator, another pen, and
// above all any byte of `@jarenjs/contract`, whose compiler is the only
// judge of what the document means. The chain carries no contract
// module in return. Measured 50054 bytes once the pen's path templates
// parse through `@jarenjs/core/route`, the suite's one template parser
// (3211 of them), in place of a scan of its own.
const contractPenResult = await build({
  stdin: {
    contents: "import { defineContract, read, http } from '@jarenjs/linq/contract'; import * as s from '@jarenjs/linq/schema'; export const C = defineContract({ id: 'c' }, { 'a.b': read({ output: s.object({ id: s.string() }), http: http({ method: 'GET', path: '/a' }) }) }).document;",
    resolveDir: process.cwd(),
    sourcefile: 'contract-pen-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});

const contractPenBytes = contractPenResult.outputFiles[0].contents.length;
linqBundles.set('contract', contractPenBytes);
const contractPenInputs = Object.values(contractPenResult.metafile.outputs)[0].inputs;
const contractPenChainLeak = Object.entries(contractPenInputs)
  .filter(([file, info]) => /packages\/linq\/src\/(sequence|document|async|concurrency|provider|sources|schema-of)\.js$/.test(file)
    && info.bytesInOutput > 0);
if (contractPenChainLeak.length > 0)
  throw new Error(`The contract pen pulled chain modules into the bundle: ${contractPenChainLeak.map(([file]) => file).join(', ')}`);
const contractPenPackageLeak = Object.entries(contractPenInputs)
  .filter(([file, info]) => /packages\/(contract|validate|emit|db|formats|refs|json)\//.test(file)
    && info.bytesInOutput > 0);
if (contractPenPackageLeak.length > 0)
  throw new Error(`The contract pen pulled a package it must not carry into the bundle: ${contractPenPackageLeak.map(([file]) => file).join(', ')}`);
const contractPenLeak = Object.entries(contractPenInputs)
  .filter(([file, info]) => /packages\/linq\/src\/(model|jslt|migration|flow|app|forms|db)\//.test(file) && info.bytesInOutput > 0);
if (contractPenLeak.length > 0)
  throw new Error(`The contract pen pulled another pen into the bundle: ${contractPenLeak.map(([file]) => file).join(', ')}`);
// Raised to 51,300 (measured 51005): the shared capture's faithful
// recording (740).
// Raised to 51,800 (measured 51785): the shared capture refuses a callback that reads its argument and answers a plain boolean (514) and explains the destructuring read it names (266).
// Raised to 52,200 (measured 52169): caller JSON copied at the pen boundary and an own-member read of the http `in` map add 384.
// Raised to 52,600 (measured 52562): core's deepFreeze, which every pen shares, freezing beneath an already frozen root with a memo of whole frozen subtrees and a cycle guard add 393.
// Raised to 52,900 (measured 52871): a contract declaration copied from the caller's spec add 309.
// Raised to 53,300 (measured 53257): the shared capture's coded refusal of JSON.stringify on a captured value add 386.
// Raised to 53,600 (measured 53526): the shared capture's coded refusal of an argument handed to an aggregate of a captured value add 269.
// Raised to 55,500 (measured 55463): the shared capture's coded refusal of an array method called on a member, with the query spelling it names add 1937.
// Raised to 55,900 (measured 55835): the shared capture's refusal to coerce a method read without its call add 391.
// Raised to 58,200 (measured 58172): the shared capture's coded refusal of every array and string method on a member, and the predicate a to-many relation's array method needs, add 2337.
// Raised to 58,900 (measured 58820): the shared capture's reading of an index off a relation as a hop for in() and all() add 648.
// Raised to 59,500 (measured 59402): core's deepFreeze freezing past 256 levels on its own frames, which every pen shares (object 523) add 523.
// Raised to 59,800 (measured 59794): the captured expression's coded refusal of a member read off a method read without its call, which every pen shares (expression 392) add 392.
// Raised to 61,100 (measured 61021): core's cloneJson copying past 256 levels on its own frames and refusing a cycle at the member that closes it, which every pen shares (object 630, walk 597) add 1227.
// Raised to 61,200 (measured 61150): a method read's own function members refused as a member read off it is, with call, apply and bind still calling it, which every pen shares (expression 129).
// Raised to 61,300 (measured 61216): the builder's date format passing a zone operand verbatim, which every pen shares (expression 66).
// Raised to 61,400 (measured 61323): the captured expression's instantOf and wallClock, which every pen shares (expression 107).
// Raised to 61,700 (measured 61664): core's escapePointerToken, isStringWhiteSpace, compareCodePoints, kebabCase and the case predicates refusing a non-string with a named TypeError, which every pen reaches through escapePointerToken (string 341).
// Raised to 62,000 (measured 61966): the shared capture's coded refusal of a cyclic value, which every pen shares (expression 301).
if (contractPenBytes > 62000)
  throw new Error(`The contract pen bundle grew to ${contractPenBytes} bytes.`);
const chainContractLeak = Object.entries(chainInputs)
  .filter(([file, info]) => file.includes('packages/linq/src/contract/') && info.bytesInOutput > 0);
if (chainContractLeak.length > 0)
  throw new Error(`The chain pulled the contract pen into the bundle: ${chainContractLeak.map(([file]) => file).join(', ')}`);
const schemaContractLeak = Object.entries(schemaInputs)
  .filter(([file, info]) => file.includes('packages/linq/src/contract/') && info.bytesInOutput > 0);
if (schemaContractLeak.length > 0)
  throw new Error(`The schema pen pulled the contract pen into the bundle: ${schemaContractLeak.map(([file]) => file).join(', ')}`);

console.log(`Tree-shaking smoke test passed (${contractPenBytes} byte contract-pen bundle, the schema pen included; no chain module, no @jarenjs/contract bytes, no other pen; the chain and the schema pen carry no contract module).`);

// The flow pen (`@jarenjs/linq/flow`) writes machine and dataflow
// documents whose guards, effect props, node queries and edge selectors
// are captures — so it carries `expression.js` and the shared root
// capture by construction, and nothing else: no chain module, no engine,
// no schema module beyond `brand.js` (a `context`/`payload` builder is a
// TYPE, and the brand is how the pen tells one), and above all no byte
// of `@jarenjs/flow`, whose compiler is the only judge of what the
// document means. The chain carries no flow module in return.
const flowPenResult = await build({
  stdin: {
    contents: "import { defineFsm, on, state, effect } from '@jarenjs/linq/flow'; export const M = defineFsm({ initial: 'a', states: ['a', state('b', { final: true })], transitions: [on('a', 'go').when((s) => s.payload.ok).to('b').effects([effect('toast', () => ({ text: 'hi' }))])] });",
    resolveDir: process.cwd(),
    sourcefile: 'flow-pen-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});

const flowPenBytes = flowPenResult.outputFiles[0].contents.length;
linqBundles.set('flow', flowPenBytes);
const flowPenInputs = Object.values(flowPenResult.metafile.outputs)[0].inputs;
const flowPenChainLeak = Object.entries(flowPenInputs)
  .filter(([file, info]) => /packages\/linq\/src\/(sequence|document|async|concurrency|provider|sources|schema-of)\.js$/.test(file)
    && info.bytesInOutput > 0);
if (flowPenChainLeak.length > 0)
  throw new Error(`The flow pen pulled chain modules into the bundle: ${flowPenChainLeak.map(([file]) => file).join(', ')}`);
const flowPenPackageLeak = Object.entries(flowPenInputs)
  .filter(([file, info]) => /packages\/(flow|contract|validate|emit|db|formats|refs|json)\//.test(file)
    && info.bytesInOutput > 0);
if (flowPenPackageLeak.length > 0)
  throw new Error(`The flow pen pulled a package it must not carry into the bundle: ${flowPenPackageLeak.map(([file]) => file).join(', ')}`);
const flowPenSchemaLeak = Object.entries(flowPenInputs)
  .filter(([file, info]) => /packages\/linq\/src\/schema\/(?!brand\.js)/.test(file) && info.bytesInOutput > 0);
if (flowPenSchemaLeak.length > 0)
  throw new Error(`The flow pen pulled schema-pen modules into the bundle: ${flowPenSchemaLeak.map(([file]) => file).join(', ')}`);
const flowPenLeak = Object.entries(flowPenInputs)
  .filter(([file, info]) => /packages\/linq\/src\/(model|jslt|migration|contract|app|forms|db)\//.test(file) && info.bytesInOutput > 0);
if (flowPenLeak.length > 0)
  throw new Error(`The flow pen pulled another pen into the bundle: ${flowPenLeak.map(([file]) => file).join(', ')}`);
// Raised to 21,000 (measured 20726): the shared capture's faithful
// recording (740).
// Raised to 21,600 (measured 21505): the shared capture refuses a callback that reads its argument and answers a plain boolean (511) and explains the destructuring read it names (268).
// Raised to 22,000 (measured 21978): core's deepFreeze, which every pen shares, freezing beneath an already frozen root with a memo of whole frozen subtrees and a cycle guard add 388.
// Raised to 22,400 (measured 22364): the shared capture's coded refusal of JSON.stringify on a captured value add 386.
// Raised to 22,700 (measured 22633): the shared capture's coded refusal of an argument handed to an aggregate of a captured value add 269.
// Raised to 24,600 (measured 24566): the shared capture's coded refusal of an array method called on a member, with the query spelling it names add 1933.
// Raised to 25,000 (measured 24934): the shared capture's refusal to coerce a method read without its call add 390.
// Raised to 27,300 (measured 27266): the shared capture's coded refusal of every array and string method on a member, and the predicate a to-many relation's array method needs, add 2332.
// Raised to 28,000 (measured 27913): the shared capture's reading of an index off a relation as a hop for in() and all() add 647.
// Raised to 28,500 (measured 28494): core's deepFreeze freezing past 256 levels on its own frames, which every pen shares (object 522) add 522.
// Raised to 28,900 (measured 28886): the captured expression's coded refusal of a member read off a method read without its call, which every pen shares (expression 392) add 392.
// Raised to 30,200 (measured 30179): core's cloneJson copying past 256 levels on its own frames and refusing a cycle at the member that closes it, which every pen shares (object 627, walk 595, string 66, renames 5) add 1293.
// Raised to 30,400 (measured 30308): a method read's own function members refused as a member read off it is, with call, apply and bind still calling it, which every pen shares (expression 129).
// Raised to 30,500 (measured 30481): the captured expression's instantOf and wallClock, which every pen shares (expression 107).
// Raised to 30,900 (measured 30822): core's escapePointerToken, isStringWhiteSpace, compareCodePoints, kebabCase and the case predicates refusing a non-string with a named TypeError, which every pen reaches through escapePointerToken (string 341).
// Raised to 31,200 (measured 31124): the shared capture's coded refusal of a cyclic value, which every pen shares (expression 301).
if (flowPenBytes > 31200)
  throw new Error(`The flow pen bundle grew to ${flowPenBytes} bytes.`);
const chainFlowLeak = Object.entries(chainInputs)
  .filter(([file, info]) => file.includes('packages/linq/src/flow/') && info.bytesInOutput > 0);
if (chainFlowLeak.length > 0)
  throw new Error(`The chain pulled the flow pen into the bundle: ${chainFlowLeak.map(([file]) => file).join(', ')}`);
const schemaFlowLeak = Object.entries(schemaInputs)
  .filter(([file, info]) => file.includes('packages/linq/src/flow/') && info.bytesInOutput > 0);
if (schemaFlowLeak.length > 0)
  throw new Error(`The schema pen pulled the flow pen into the bundle: ${schemaFlowLeak.map(([file]) => file).join(', ')}`);

console.log(`Tree-shaking smoke test passed (${flowPenBytes} byte flow-pen bundle; no chain module, no @jarenjs/flow bytes, no schema module beyond brand.js, no other pen; the chain and the schema pen carry no flow module).`);

// The app pen (`@jarenjs/linq/app`) writes `jaren-app` 0.1 documents
// whose state is a schema-pen builder, whose view is the JSLT pen's
// stylesheet and whose actions are captures — so the probe measures the
// three pens together (an app without a view and a state is not an app),
// and the ceiling is that measured set. What it must NOT carry: a chain
// module, and above all any byte of `@jarenjs/app`, `@jarenjs/view` or
// `@jarenjs/json` — the loop's compiler is the only judge of what an app
// means. The chain carries no app module in return.
const appPenResult = await build({
  stdin: {
    contents: "import { defineApp, action, transition, append, bind } from '@jarenjs/linq/app'; import { rule } from '@jarenjs/linq/jslt'; import * as s from '@jarenjs/linq/schema'; export const A = defineApp({ state: s.object({ todos: s.array(s.string()).default([]) }), view: [rule('$', (v) => ['ul', { on: { click: bind('todo/add', { payload: { text: v.draft } }) } }])], actions: { 'todo/add': action((st, x) => transition({ patch: [append((c) => c.todos, x.payload)] })) } }).document;",
    resolveDir: process.cwd(),
    sourcefile: 'app-pen-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});

const appPenBytes = appPenResult.outputFiles[0].contents.length;
linqBundles.set('app', appPenBytes);
const appPenInputs = Object.values(appPenResult.metafile.outputs)[0].inputs;
const appPenChainLeak = Object.entries(appPenInputs)
  .filter(([file, info]) => /packages\/linq\/src\/(sequence|document|async|concurrency|provider|sources|schema-of)\.js$/.test(file)
    && info.bytesInOutput > 0);
if (appPenChainLeak.length > 0)
  throw new Error(`The app pen pulled chain modules into the bundle: ${appPenChainLeak.map(([file]) => file).join(', ')}`);
const appPenPackageLeak = Object.entries(appPenInputs)
  .filter(([file, info]) => /packages\/(app|view|forms|flow|contract|validate|emit|db|formats|refs|json)\//.test(file)
    && info.bytesInOutput > 0);
if (appPenPackageLeak.length > 0)
  throw new Error(`The app pen pulled a package it must not carry into the bundle: ${appPenPackageLeak.map(([file]) => file).join(', ')}`);
const appPenLeak = Object.entries(appPenInputs)
  .filter(([file, info]) => /packages\/linq\/src\/(model|migration|contract|flow|forms|db)\//.test(file) && info.bytesInOutput > 0);
if (appPenLeak.length > 0)
  throw new Error(`The app pen pulled another pen into the bundle: ${appPenLeak.map(([file]) => file).join(', ')}`);
// Raised to 53,800 (measured 53705): the shared capture refuses a callback that reads its argument and answers a plain boolean (514) and explains the destructuring read it names (270).
// Raised to 54,000 (measured 53968): caller JSON copied at the pen boundary and its worded refusals add 263.
// Raised to 54,400 (measured 54359): core's deepFreeze, which every pen shares, freezing beneath an already frozen root with a memo of whole frozen subtrees and a cycle guard add 391.
// Raised to 54,800 (measured 54700): the shared capture's coded refusal of JSON.stringify on a captured value add 386.
// Raised to 55,000 (measured 54969): the shared capture's coded refusal of an argument handed to an aggregate of a captured value add 269.
// Raised to 57,000 (measured 56908): the shared capture's coded refusal of an array method called on a member, with the query spelling it names add 1939.
// Raised to 57,300 (measured 57281): the shared capture's refusal to coerce a method read without its call add 392.
// Raised to 59,700 (measured 59619): the shared capture's coded refusal of every array and string method on a member, and the predicate a to-many relation's array method needs, add 2338.
// Raised to 60,300 (measured 60267): the shared capture's reading of an index off a relation as a hop for in() and all() add 648.
// Raised to 60,400 (measured 60313): core's located cycle refusal add 46.
// Raised to 60,900 (measured 60886): core's deepFreeze freezing past 256 levels on its own frames, which every pen shares (object 523) add 523.
// Raised to 61,300 (measured 61278): the captured expression's coded refusal of a member read off a method read without its call, which every pen shares (expression 392) add 392.
// Raised to 62,600 (measured 62505): core's cloneJson copying past 256 levels on its own frames and refusing a cycle at the member that closes it, which every pen shares (object 630, walk 597) add 1227.
// Raised to 62,700 (measured 62634): a method read's own function members refused as a member read off it is, with call, apply and bind still calling it, which every pen shares (expression 129).
// Raised to 62,900 (measured 62807): the captured expression's instantOf and wallClock, which every pen shares (expression 107).
// Raised to 63,200 (measured 63148): core's escapePointerToken, isStringWhiteSpace, compareCodePoints, kebabCase and the case predicates refusing a non-string with a named TypeError, which every pen reaches through escapePointerToken (string 341).
// Raised to 64,500 (measured 64469): the shared capture's coded refusal of a cyclic value, which every pen shares (expression 301, patch 932, conditional 83): a builder patch path given as an expression.
if (appPenBytes > 64500)
  throw new Error(`The app pen bundle grew to ${appPenBytes} bytes.`);
const chainAppLeak = Object.entries(chainInputs)
  .filter(([file, info]) => file.includes('packages/linq/src/app/') && info.bytesInOutput > 0);
if (chainAppLeak.length > 0)
  throw new Error(`The chain pulled the app pen into the bundle: ${chainAppLeak.map(([file]) => file).join(', ')}`);
const schemaAppLeak = Object.entries(schemaInputs)
  .filter(([file, info]) => file.includes('packages/linq/src/app/') && info.bytesInOutput > 0);
if (schemaAppLeak.length > 0)
  throw new Error(`The schema pen pulled the app pen into the bundle: ${schemaAppLeak.map(([file]) => file).join(', ')}`);

console.log(`Tree-shaking smoke test passed (${appPenBytes} byte app-pen bundle, the schema and JSLT pens included; no chain module, no @jarenjs/app or @jarenjs/view bytes, no other pen; the chain and the schema pen carry no app module).`);

// The forms pen (`@jarenjs/linq/forms`) is the schema pen plus one
// annotation method and the submit twin, so its bundle IS a schema-pen
// bundle by construction — what the probe holds is that it stays one:
// no `@jarenjs/forms` bytes (the model reader is the only judge of what
// a rule means), no model pen (the two subclass the same base and must
// not drag each other in), no chain module beyond the shared capture.
const formsPenResult = await build({
  stdin: {
    contents: "import * as f from '@jarenjs/linq/forms'; import { assertOnSubmit } from '@jarenjs/linq/forms'; export const F = assertOnSubmit(f.object({ vatId: f.string().form({ visible: (c) => c.root.company.ne(''), assert: (c) => c.value.ne(''), message: 'required' }) }));",
    resolveDir: process.cwd(),
    sourcefile: 'forms-pen-consumer.js',
  },
  bundle: true,
  format: 'esm',
  metafile: true,
  minify: true,
  platform: 'neutral',
  treeShaking: true,
  write: false,
});

const formsPenBytes = formsPenResult.outputFiles[0].contents.length;
linqBundles.set('forms', formsPenBytes);
const formsPenInputs = Object.values(formsPenResult.metafile.outputs)[0].inputs;
const formsPenChainLeak = Object.entries(formsPenInputs)
  .filter(([file, info]) => /packages\/linq\/src\/(sequence|document|async|concurrency|provider|sources|schema-of)\.js$/.test(file)
    && info.bytesInOutput > 0);
if (formsPenChainLeak.length > 0)
  throw new Error(`The forms pen pulled chain modules into the bundle: ${formsPenChainLeak.map(([file]) => file).join(', ')}`);
const formsPenPackageLeak = Object.entries(formsPenInputs)
  .filter(([file, info]) => /packages\/(forms|app|view|flow|contract|validate|emit|db|formats|refs|json)\//.test(file)
    && info.bytesInOutput > 0);
if (formsPenPackageLeak.length > 0)
  throw new Error(`The forms pen pulled a package it must not carry into the bundle: ${formsPenPackageLeak.map(([file]) => file).join(', ')}`);
const formsPenLeak = Object.entries(formsPenInputs)
  .filter(([file, info]) => /packages\/linq\/src\/(model|jslt|migration|contract|flow|app|db)\//.test(file) && info.bytesInOutput > 0);
if (formsPenLeak.length > 0)
  throw new Error(`The forms pen pulled another pen into the bundle: ${formsPenLeak.map(([file]) => file).join(', ')}`);
// Raised to 42,800 (measured 42725): the shared capture refuses a callback that reads its argument and answers a plain boolean (541) and explains the destructuring read it names (281).
// Raised to 43,000 (measured 42997): caller JSON copied at the pen boundary and its worded refusals add 272.
// Raised to 43,400 (measured 43389): core's deepFreeze, which every pen shares, freezing beneath an already frozen root with a memo of whole frozen subtrees and a cycle guard add 392.
// Raised to 43,600 (measured 43566): the vacuous assert on a tuple slot the data does not hold yet adds 177.
// Raised to 44,000 (measured 43952): the shared capture's coded refusal of JSON.stringify on a captured value add 386.
// Raised to 44,300 (measured 44221): the shared capture's coded refusal of an argument handed to an aggregate of a captured value add 269.
// Raised to 46,200 (measured 46161): the shared capture's coded refusal of an array method called on a member, with the query spelling it names add 1940.
// Raised to 46,600 (measured 46534): the shared capture's refusal to coerce a method read without its call add 392.
// Raised to 48,900 (measured 48869): the shared capture's coded refusal of every array and string method on a member, and the predicate a to-many relation's array method needs, add 2335.
// Raised to 49,600 (measured 49517): the shared capture's reading of an index off a relation as a hop for in() and all() add 648.
// Raised to 50,100 (measured 50099): core's deepFreeze freezing past 256 levels on its own frames, which every pen shares (object 523) add 523.
// Raised to 50,500 (measured 50491): the captured expression's coded refusal of a member read off a method read without its call, which every pen shares (expression 392) add 392.
// Raised to 51,800 (measured 51718): core's cloneJson copying past 256 levels on its own frames and refusing a cycle at the member that closes it, which every pen shares (object 630, walk 597) add 1227.
// Raised to 51,900 (measured 51847): a method read's own function members refused as a member read off it is, with call, apply and bind still calling it, which every pen shares (expression 129).
// Raised to 52,000 (measured 51913): the builder's date format passing a zone operand verbatim, which every pen shares (expression 66).
// Raised to 52,100 (measured 52020): the captured expression's instantOf and wallClock, which every pen shares (expression 107).
// Raised to 52,400 (measured 52361): core's escapePointerToken, isStringWhiteSpace, compareCodePoints, kebabCase and the case predicates refusing a non-string with a named TypeError, which every pen reaches through escapePointerToken (string 341).
// Raised to 52,700 (measured 52663): the shared capture's coded refusal of a cyclic value, which every pen shares (expression 301).
if (formsPenBytes > 52700)
  throw new Error(`The forms pen bundle grew to ${formsPenBytes} bytes.`);
const chainFormsLeak = Object.entries(chainInputs)
  .filter(([file, info]) => file.includes('packages/linq/src/forms/') && info.bytesInOutput > 0);
if (chainFormsLeak.length > 0)
  throw new Error(`The chain pulled the forms pen into the bundle: ${chainFormsLeak.map(([file]) => file).join(', ')}`);
const schemaFormsLeak = Object.entries(schemaInputs)
  .filter(([file, info]) => file.includes('packages/linq/src/forms/') && info.bytesInOutput > 0);
if (schemaFormsLeak.length > 0)
  throw new Error(`The schema pen pulled the forms pen into the bundle: ${schemaFormsLeak.map(([file]) => file).join(', ')}`);

console.log(`Tree-shaking smoke test passed (${formsPenBytes} byte forms-pen bundle; no chain module, no @jarenjs/forms bytes, no model pen).`);

// Every authored-format entry point is isolated from target engines and the chain.
for (const [pen, probe] of Object.entries(AUTHORED_PEN_PROBES)) {
  const result = await build({
    stdin: { contents: probe.source, resolveDir: process.cwd(), sourcefile: `${pen}-pen-consumer.js` },
    bundle: true, format: 'esm', metafile: true, minify: true,
    platform: 'neutral', treeShaking: true, write: false,
  });
  const bytes = result.outputFiles[0].contents.length;
  const inputs = Object.entries(Object.values(result.metafile.outputs)[0].inputs)
    .filter(([, info]) => info.bytesInOutput > 0).map(([file]) => file);
  const forbidden = inputs.filter((file) =>
    /components\//.test(file)
    || /packages\/(?!core\/|linq\/)/.test(file)
    || (/packages\/linq\/src\/[^/]+\//.test(file) && !file.includes(`/src/${pen}/`))
    || /packages\/linq\/src\/(sequence|document|async|concurrency|provider|sources|schema-of)\.js$/.test(file));
  if (forbidden.length) throw new Error(`${pen} pen imported runtime engines, another pen or chain modules: ${forbidden}`);
  if (bytes > probe.maxBytes) throw new Error(`${pen} pen grew to ${bytes} bytes (budget ${probe.maxBytes})`);
  for (const inputs of [chainInputs, schemaInputs]) {
    if (Object.entries(inputs).some(([file, info]) => file.includes(`/src/${pen}/`) && info.bytesInOutput > 0))
      throw new Error(`The chain or schema pen imported the ${pen} pen`);
  }
  linqBundles.set(pen, bytes);
  console.log(`Tree-shaking passed (${pen}: ${bytes} bytes; no target engine or chain modules).`);
}

const formulaPen = await build({ stdin: { contents: "import { defineFormula } from '@jarenjs/linq/formula'; export const doc = defineFormula('amount', { $mul: ['$.price', '$.quantity'] });", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', minify: true, metafile: true });
const formulaPenBytes = formulaPen.outputFiles[0].contents.length;
if (formulaPenBytes > 32768) throw new Error('Formula authoring exceeds its 32 KiB bundle ceiling');
if (Object.entries(Object.values(formulaPen.metafile.outputs)[0].inputs).some(([file, info]) => info.bytesInOutput > 0 && /json\/src\/query\/|packages\/(view|app|db|validate)|components\//.test(file))) throw new Error('Formula authoring pulled an evaluator or component into its output');
linqBundles.set('formula', formulaPenBytes);
// The core validator compiles without the query vocabulary, so a bundle that
// validates and never compiles a `$query` holds no query engine.
const coreValidator = await build({ stdin: { contents: "import { JarenValidator } from '@jarenjs/validate/core'; export const validate = new JarenValidator().compile({ type: 'string' });", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', minify: true, metafile: true, platform: 'browser' });
const coreValidatorQuery = Object.entries(Object.values(coreValidator.metafile.outputs)[0].inputs)
  .filter(([file, info]) => info.bytesInOutput > 0 && /json\/src\/query\/(?!pointer|errors)|validate\/src\/(query|query-keyword|index)\.js$/.test(file)).map(([file]) => file);
if (coreValidatorQuery.length) throw new Error(`The core validator pulled the query vocabulary into its output: ${coreValidatorQuery.join(', ')}`);
console.log(`Tree-shaking passed (the core validator: ${coreValidator.outputFiles[0].contents.length} bytes, no query engine).`);
// The core contract compiler compiles a contract's schemas, and checks its
// defaults, on the core validator, so a bundle that compiles contracts whose
// schemas spell no `$query` holds no query engine either.
const coreContract = await build({ stdin: { contents: "import { compileContract } from '@jarenjs/contract/core'; export const contract = compileContract({ $contract: '0.1', operations: {} });", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', minify: true, metafile: true, platform: 'browser' });
const coreContractQuery = Object.entries(Object.values(coreContract.metafile.outputs)[0].inputs)
  .filter(([file, info]) => info.bytesInOutput > 0 && /json\/src\/query\/(?!pointer|errors)|validate\/src\/(query|query-keyword|index|normalize-query)\.js$/.test(file)).map(([file]) => file);
if (coreContractQuery.length) throw new Error(`The core contract compiler pulled the query vocabulary into its output: ${coreContractQuery.join(', ')}`);
console.log(`Tree-shaking passed (the core contract compiler: ${coreContract.outputFiles[0].contents.length} bytes, no query engine).`);
// The HTTP client checks a URL's path and query members on the class of
// validator that compiled the contract, so a client of a core-compiled
// contract holds no query engine either.
const coreClient = await build({ stdin: { contents: "import { compileContract } from '@jarenjs/contract/core'; import { openHttpClient } from '@jarenjs/contract/client'; export const client = openHttpClient(compileContract({ $contract: '0.1', operations: {} }), { baseUrl: 'http://x' });", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', minify: true, metafile: true, platform: 'browser' });
const coreClientQuery = Object.entries(Object.values(coreClient.metafile.outputs)[0].inputs)
  .filter(([file, info]) => info.bytesInOutput > 0 && /json\/src\/query\/(?!pointer|errors)|validate\/src\/(query|query-keyword|index|normalize-query)\.js$/.test(file)).map(([file]) => file);
if (coreClientQuery.length) throw new Error(`The HTTP client of a core-compiled contract pulled the query vocabulary into its output: ${coreClientQuery.join(', ')}`);
console.log(`Tree-shaking passed (the HTTP client of a core-compiled contract: ${coreClient.outputFiles[0].contents.length} bytes, no query engine).`);
console.log(`Formula authoring tree shaking passed (${formulaPenBytes} bytes).`);

// ---- the component rule, measured (docs/workflow/CONVENTIONS.md §1) ----
// No component imports another: a host hands mermaid's plugin to md and
// charts' pie renderer to mermaid. The probe reads the IMPORT GRAPH, not a
// tree-shaken bundle — a browser loading these modules unbundled fetches
// every static import whatever is used, so `sideEffects` hints are
// ignored and nothing is shaken: a re-export of a diagram plugin is a
// leak here even where a bundler would drop it.
/** @type {Map<string, number>} */
const componentBundles = new Map();
for (const [entry, forbidden] of [
  ['@jarenjs/md', /components\/(mermaid|charts)\//],
  ['@jarenjs/md/component', /components\/(mermaid|charts)\//],
  ['@jarenjs/md/plugins', /components\/(mermaid|charts)\//],
  ['@jarenjs/mermaid', /components\/(charts|md)\//],
  ['@jarenjs/mermaid/plugin', /components\/(charts|md)\//],
  ['@jarenjs/mermaid/component', /components\/(charts|md)\//],
]) {
  const graph = await build({
    stdin: { contents: `export * from '${entry}';`, resolveDir: process.cwd(), sourcefile: 'component-graph.js' },
    bundle: true, format: 'esm', platform: 'browser', treeShaking: false, ignoreAnnotations: true,
    metafile: true, write: false, logLevel: 'silent',
  });
  const leaked = Object.keys(graph.metafile.inputs).filter((file) => forbidden.test(file));
  if (leaked.length) throw new Error(`${entry} imports another component: ${leaked.join(', ')}`);
}
// what each costs a consumer who uses it and nothing else, tree-shaken
for (const [name, contents] of [
  ['md', "import { parseMarkdown, mdToVnode } from '@jarenjs/md'; export const render = (s) => mdToVnode(parseMarkdown(s));"],
  ['mermaid', "import { diagramToVnode } from '@jarenjs/mermaid'; export const render = (s) => diagramToVnode(s);"],
]) {
  const result = await build({
    stdin: { contents, resolveDir: process.cwd(), sourcefile: `${name}-consumer.js` },
    bundle: true, format: 'esm', platform: 'browser', treeShaking: true, minify: true, write: false,
  });
  componentBundles.set(name, result.outputFiles[0].contents.length);
}
console.log('Component rule passed (md imports no mermaid or charts module, mermaid no charts or md module, '
  + `unbundled; md ${componentBundles.get('md')} bytes, mermaid ${componentBundles.get('mermaid')} bytes tree-shaken).`);

// ---- the measured baseline ----
// Every figure this repository publishes about a `@jarenjs/linq` subpath
// — docs/CONSUMING.md's rounded table, each pen document's `## 7. Cost`
// headline, the chain's four §17 figures, and every sentence in one
// document that quotes another subpath's price — is baked from the file
// written here, through the same marker layer the benchmark figures use
// (`npm run docs:derive`). This script is where the measuring
// happens and therefore where the baseline is written; it is not where
// prose is read.
//
// That split is the point. Reading the documents HERE is what this
// script used to do, with one bespoke regex per shape, and it could only
// check the shapes somebody remembered to write a regex for: the ten
// sentences that quote another subpath's price had none, and were 94
// bytes stale across seven documents before anything noticed. A baked
// figure has no such gap — there is one number, and every quotation of
// it is spliced from that number.
const BASELINE = 'benchmark/bundle-sizes.json';
const kb = (bytes) => Math.round(bytes / 1000);
const measured = {
  bundles: Object.fromEntries(linqBundles),
  chain: { own: chainOwnBytes, withSchemaPen: chainPairBytes, shared: chainSharedBytes },
  components: Object.fromEntries(componentBundles),
};
const asJson = `${JSON.stringify(measured, null, 2)}\n`;

if (process.argv.includes('--write')) {
  writeFileSync(BASELINE, asJson);
  console.log(`Tree-shaking baseline WRITTEN to ${BASELINE} (${linqBundles.size} subpaths). `
    + 'Run `npm run docs:derive` to bake the documents from it.');
}
else {
  const committed = readFileSync(BASELINE, 'utf8');
  if (committed !== asJson) {
    const was = JSON.parse(committed);
    const moved = [...linqBundles]
      .filter(([name, bytes]) => was.bundles?.[name] !== bytes)
      .map(([name, bytes]) => `  ${name}: committed ${was.bundles?.[name] ?? '(absent)'}, measured ${bytes}`);
    for (const [key, bytes] of Object.entries(measured.chain)) {
      if (was.chain?.[key] !== bytes) moved.push(`  chain.${key}: committed ${was.chain?.[key] ?? '(absent)'}, measured ${bytes}`);
    }
    for (const [key, bytes] of Object.entries(measured.components)) {
      if (was.components?.[key] !== bytes) moved.push(`  components.${key}: committed ${was.components?.[key] ?? '(absent)'}, measured ${bytes}`);
    }
    throw new Error(`${BASELINE} is stale:\n${moved.join('\n') || '  (formatting only)'}\n`
      + 'Re-measure with `npm run test:tree-shaking -- --write`, then bake the documents '
      + 'with `npm run docs:derive`. Every published subpath price derives from this file.');
  }
  console.log(`Tree-shaking smoke test passed (${linqBundles.size} @jarenjs/linq subpath bundles `
    + `equal to the committed baseline: `
    + [...linqBundles].map(([name, bytes]) => `${name} ${kb(bytes)} kB`).join(', ') + ').');
}

// Browser consumers retain wasm/storage support without any Node transport.
const dbBrowser = await build({
  stdin: { contents: "export { openStore } from '@jarenjs/db'; export { wasmDriver, sqlite3Handle, indexedDbSnapshotHandle } from '@jarenjs/db/wasm';",
    resolveDir: process.cwd(), sourcefile: 'db-browser-consumer.js' },
  bundle: true, format: 'esm', platform: 'browser', treeShaking: true,
  minify: true, metafile: true, write: false,
});
const remoteInputs = Object.keys(dbBrowser.metafile.inputs).filter((file) =>
  /drivers\/(node|worker-)/.test(file));
if (remoteInputs.length) throw new Error(`Node worker transport entered browser bundle: ${remoteInputs.join(', ')}`);
console.log(`DB browser isolation passed (${dbBrowser.outputFiles[0].contents.length} bytes; zero Node transport modules).`);

// Flat machines keep their small pure surface; statecharts add control only.
// Composition remains browser-compatible and imports no Node scheduler/store.
for (const [name, symbol, forbidden] of [
  ['fsm', 'compileFsm', ['statechart.js', 'workflow.js', 'dag.js']],
  ['statechart', 'compileStatechart', ['workflow.js', 'dag.js']],
  ['workflow', 'compileWorkflow', []],
]) {
  const result = await build({
    stdin: { contents: `export { ${symbol} } from '@jarenjs/flow';`, resolveDir: process.cwd(), sourcefile: `flow-${name}-consumer.js` },
    bundle: true, format: 'esm', platform: 'browser', treeShaking: true,
    minify: true, metafile: true, write: false,
  });
  const inputs = Object.entries(Object.values(result.metafile.outputs)[0].inputs);
  const leaked = inputs.filter(([path, info]) => info.bytesInOutput > 0
    && forbidden.some((file) => path.endsWith(`packages/flow/src/${file}`)));
  if (leaked.length) throw new Error(`Flow ${name} retained unrelated engines: ${leaked.map(([path]) => path).join(', ')}`);
  console.log(`Flow ${name} browser isolation passed (${result.outputFiles[0].contents.length} bytes).`);
}

// Collection geometry never pulls presentation, storage or retained reference engines into a bundle.
const collectionGeometry = await build({stdin:{contents:"export { fixedRange } from '@jarenjs/core/virtual';",resolveDir:process.cwd()},
  bundle:true,write:false,platform:'neutral',format:'esm',minify:true,metafile:true});
if (collectionGeometry.outputFiles[0].contents.length > 2500) throw new Error('Fixed range bundle exceeds geometry budget');
if (Object.keys(collectionGeometry.metafile.inputs).some((file)=>/packages\/(view|app|db|linq)|components\//.test(file)))
  throw new Error('Geometry imported a presentation or data owner');
const collectionEngine = await build({stdin:{contents:"export { createCollection } from '@jarenjs/collection';",resolveDir:process.cwd()},
  bundle:true,write:false,platform:'neutral',format:'esm',minify:true,metafile:true});
if (Object.keys(collectionEngine.metafile.inputs).some((file)=>/packages\/(app|db|linq)|src\/component\//.test(file)))
  throw new Error('Collection engine imported coordination or the DOM component');
console.log(`Collection geometry/engine tree shaking passed (${collectionGeometry.outputFiles[0].contents.length}/${collectionEngine.outputFiles[0].contents.length} bytes).`);

// The iCalendar codec's canonical entries carry none of the lossless editor: only patchIcal reaches ical-lossless.js.
const canonicalIcal = await build({stdin:{contents:"export { parseIcal, createIcalReader, iterateIcal, stringifyIcal, createIcalWriter } from '@jarenjs/josl/ical';",resolveDir:process.cwd()},
  bundle:true,write:false,minify:true,format:'esm',platform:'neutral',metafile:true});
const canonicalIcalInputs = Object.values(canonicalIcal.metafile.outputs)[0].inputs;
if (Object.entries(canonicalIcalInputs).some(([file, { bytesInOutput }])=>file.endsWith('ical-lossless.js') && bytesInOutput > 0))
  throw new Error('The canonical iCalendar entries bundled the lossless editor (ical-lossless.js)');
console.log(`iCalendar canonical tree shaking passed (${canonicalIcal.outputFiles[0].contents.length} bytes, no lossless editor).`);

// Lexical mechanics are an opt-in core closure, independent of host adapters and reference engines.
const lexicalEngine = await build({stdin:{contents:"export { compileLexical } from '@jarenjs/core/search';",resolveDir:process.cwd()},
  bundle:true,write:false,minify:true,format:'esm',platform:'browser',metafile:true});
if (Object.keys(lexicalEngine.metafile.inputs).some(file=>/packages\/(json|linq|db|app|ai|view)|components\/|node_modules\//.test(file)))
  throw new Error('Lexical mechanics imported a host, higher layer or external dependency');
if (gzipSync(lexicalEngine.outputFiles[0].contents).length > 65536) throw new Error('Lexical browser bundle exceeds frozen budget');
console.log(`Lexical tree shaking passed (${gzipSync(lexicalEngine.outputFiles[0].contents).length} gzip bytes).`);

for (const [entry, forbidden] of [
  ["export { createCommand } from '@jarenjs/contract/command';", /packages\/(flow|linq|db|app|ai)/],
  ["export { createExternalEffects } from '@jarenjs/flow';", /packages\/(contract|linq|db|ai)/],
  ["export { createProviderExecutor } from '@jarenjs/contract/provider';", /packages\/(ai|flow|linq|db)|provider\/(compile|run)\.js/],
  ["export { createIngestion } from '@jarenjs/flow';", /packages\/(contract|linq|db|ai)/],
  ["export { createScheduler } from '@jarenjs/core/schedule';", /packages\/(json|contract|flow|linq|db|ai)/],
]) {
  const bundle = await build({ stdin: { contents: entry, resolveDir: process.cwd() },
    bundle: true, minify: true, format: 'esm', platform: 'browser', write: false, metafile: true });
  const retained = Object.values(bundle.metafile.outputs).flatMap((output) => Object.entries(output.inputs));
  if (retained.some(([file, info]) => info.bytesInOutput > 0 && forbidden.test(file))) throw new Error('Provider composition violates owner isolation');
  console.log(`Provider owner isolation passed (${bundle.outputFiles[0].contents.length} bytes).`);
}

const ruleEngine = await build({ stdin: { contents: "export { createRuleEditor } from '@jarenjs/rules';", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', minify: true, metafile: true });
if (Object.keys(ruleEngine.metafile.inputs).some((file) => /packages\/(json|app|forms|db|linq)|src\/component\//.test(file))) throw new Error('Rule engine imports orchestration or an evaluator');
const formulaEngine = await build({ stdin: { contents: "export { compileFormula } from '@jarenjs/json/formula';", resolveDir: process.cwd() }, bundle: true, write: false, format: 'esm', minify: true, metafile: true });
if (Object.keys(formulaEngine.metafile.inputs).some((file) => /components\/|packages\/(app|view|db|validate)/.test(file))) throw new Error('Formula engine reverses dependency direction');
console.log(`Rule/formula tree shaking passed (${ruleEngine.outputFiles[0].contents.length}/${formulaEngine.outputFiles[0].contents.length} bytes).`);

// Pure host utilities stay browser-safe; the explicit process owner is never
// resolved through core's root or the search/stats/text barrels.
const hostPrimitives = await build({ stdin: { contents:
  "export {isFn} from '@jarenjs/core'; export {pairedBootstrap} from '@jarenjs/core/stats';"
  + "export {reciprocalRankFusion} from '@jarenjs/core/search'; export {compileTextEdits} from '@jarenjs/core/text/edits';",
  resolveDir: process.cwd() }, bundle: true, write: false, minify: true, metafile: true, platform: 'browser', format: 'esm' });
if (Object.keys(hostPrimitives.metafile.inputs).some(file => file.endsWith('/process-node.js')))
  throw new Error('Pure core browser imports resolved the optional Node process executor.');
console.log('Browser host primitives exclude the Node process executor.');

// The recorder belongs in an app's first download: one module that imports
// nothing, held to the size its reference page promises.
const recorder = await build({ stdin: { contents: "export { createRecorder } from '@jarenjs/core/recorder';", resolveDir: process.cwd() },
  bundle: true, write: false, minify: true, metafile: true, platform: 'browser', format: 'esm' });
const recorderModules = Object.keys(recorder.metafile.inputs).filter((file) => file !== '<stdin>');
if (recorderModules.length !== 1 || !recorderModules[0].endsWith('packages/core/src/recorder.js'))
  throw new Error(`The recorder bundles more than itself: ${recorderModules.join(', ')}`);
const recorderGzip = gzipSync(recorder.outputFiles[0].contents, { level: 9 }).length;
if (recorderGzip > 1500) throw new Error(`The recorder grew to ${recorderGzip} gzipped bytes; its page promises 1,500.`);
console.log(`Recorder bundles alone (${recorder.outputFiles[0].contents.length} bytes, ${recorderGzip} gzipped).`);

// Node does not tree-shake. A server that imports a subpath loads every
// module the subpath's static import graph names and holds them for the
// life of the process, so the bundles above are a bundler's price and not
// a server's. The server's price is measured here for every importable
// subpath of every public package — the modules a fresh Node process
// loads for that one import, by package, and the live heap they hold —
// and committed beside the bundle baseline, where `npm run docs:derive`
// bakes it into docs/CONSUMING.md. A module count is a function of the
// tree, so one that moves fails this check until it is re-measured; a
// heap differs between processes and hosts, so `--write` takes each as
// the median of several fresh processes and the check never compares it.
// Last, because it is the slow part: a process per subpath.
const CLOSURES = 'benchmark/node-closures.json';
const closureRoot = fileURLToPath(new URL('../', import.meta.url));
const closureWorkspaces = publicWorkspaces(closureRoot);
if (process.argv.includes('--write')) {
  const closures = measureClosures({ cwd: closureRoot, workspaces: closureWorkspaces, runs: CLOSURE_RUNS });
  writeFileSync(join(closureRoot, CLOSURES), serializeClosures(closures));
  console.log(`Node closure baseline WRITTEN to ${CLOSURES} (${Object.keys(closures.subpaths).length} subpaths, `
    + `${CLOSURE_RUNS} fresh processes each). Run \`npm run docs:derive\` to bake the documents from it.`);
}
else {
  const closures = measureClosures({ cwd: closureRoot, workspaces: closureWorkspaces, runs: 1 });
  const stale = staleClosures(JSON.parse(readFileSync(join(closureRoot, CLOSURES), 'utf8')), closures);
  if (stale.length > 0) {
    throw new Error(`${CLOSURES} is stale:\n${stale.join('\n')}\n`
      + 'Re-measure with `npm run test:tree-shaking -- --write`, then bake the documents '
      + 'with `npm run docs:derive`. Every published Node closure derives from this file.');
  }
  console.log(`Node closure check passed (${Object.keys(closures.subpaths).length} subpaths load the committed module counts).`);
}
