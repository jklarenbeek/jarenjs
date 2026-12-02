#!/usr/bin/env node
//@ts-check
/**
 * @file The `jaren-contract` command: compile a contract document and
 * print or write one of its projections — `describe` (the `describe()`
 * summary), `public` (the public projection), `openapi`, `types`
 * (TypeScript declarations), `docs` (Markdown) — with `--check` to fail
 * CI when a written artifact has drifted from what the document projects
 * today; plus `diff --from a.json --to b.json`, the classified change
 * report (docs/CONTRACT-FORMAT.md §13), whose `--fail-on <classes>`
 * makes it a compatibility gate. Exit codes: 0 current/written (diff:
 * no failing class), 1 drift under `--check` (diff: a `--fail-on` class
 * is non-empty), 2 a usage error, an unreadable document or a compile
 * refusal (printed as `code docPath message`).
 */

import * as fs from 'node:fs';
import * as path from 'node:path';

import { compileContract } from './compile-query.js';
import { ContractCompileError, ContractHostError } from './errors.js';
import { diffContracts } from './diff.js';
import { lintContract, LINT_RULES } from './lint.js';
import { loadDocument } from '@jarenjs/json/node';
import { publicProjection } from './public.js';
import { toOpenApi } from './project/openapi.js';

const USAGE = `jaren-contract — projections of a jaren-contract document

Usage:
  jaren-contract <command> --contract <file> [--out <dir|file>] [--check] [options]
  jaren-contract diff --from <file> --to <file> [--fail-on <class,…>] [--audience all]
  jaren-contract lint --contract <file> [--fail-on <rule,…|all>]

Commands:
  describe   The describe() summary (JSON): every operation's resolved binding and policy
  public     The public projection (JSON): itself a $contract document — what a client needs, what the revision hashes
  openapi    An OpenAPI 3.1 document (JSON)
  types      TypeScript declarations (.d.ts): operation types, Operations, Client, Handlers
  docs       Markdown reference documentation
  diff       The classified changes from --from to --to (JSON: breaking, additive, neutral, unknown)
  lint       Authoring findings the compiler lets through (JSON: rule, op, docPath, message)

Options:
  --contract <file>     The $contract document (required except for diff)
  --out <dir|file>      Write here instead of printing; a directory gets <id>.<ext>
  --check               Do not write; exit 1 when the file at --out differs (for CI)
  --info-title <text>   openapi: the info.title (default: the contract id)
  --info-version <text> openapi: the info.version (default: the contract version)
  --lenient             openapi: drop and report keywords the projection would refuse
  --from <file>         diff: the contract consumers hold today
  --to <file>           diff: the contract they would meet
  --fail-on <class,…>   diff: exit 1 when any named class (breaking, additive, neutral, unknown) is non-empty;
                        lint: exit 1 when any named rule (or 'all') has a finding
  --audience all        diff: run the rules on server-audience operations too (an internal gate)
  --help                This text

Exit codes: 0 current or written (diff: no failing class), 1 drift under
--check (diff: a --fail-on class is non-empty), 2 a usage error, an
unreadable document, or a compile refusal (printed as code docPath message).

Examples:
  jaren-contract describe --contract shop.json
  jaren-contract openapi --contract shop.json --out api/ --info-title Shop
  jaren-contract types --contract shop.json --out src/shop.d.ts --check
  jaren-contract diff --from api/v1.json --to api/v2.json --fail-on breaking
  jaren-contract diff --from api/v1.json --to api/v2.json --fail-on breaking,unknown
  jaren-contract diff --from api/v1.json --to api/v2.json --fail-on breaking --audience all
  jaren-contract lint --contract api/v2.json --fail-on all
`;

const COMMANDS = /** @type {const} */ ({
  describe: { extension: '.describe.json' },
  public: { extension: '.public.json' },
  openapi: { extension: '.openapi.json' },
  types: { extension: '.d.ts' },
  docs: { extension: '.md' },
});

/** The options each command reads: any other is a usage error, never silently ignored. */
const COMMAND_OPTIONS = /** @type {Record<string, readonly string[]>} */ ({
  describe: ['--contract', '--out', '--check'],
  public: ['--contract', '--out', '--check'],
  openapi: ['--contract', '--out', '--check', '--lenient', '--info-title', '--info-version'],
  types: ['--contract', '--out', '--check'],
  docs: ['--contract', '--out', '--check'],
  diff: ['--from', '--to', '--fail-on', '--audience'],
  lint: ['--contract', '--fail-on'],
});

/**
 * @param {string[]} argv
 */
function parseArgs(argv) {
  const options = {
    command: /** @type {string | null} */ (null), contract: /** @type {string | null} */ (null),
    out: /** @type {string | null} */ (null), check: false, help: false, lenient: false,
    infoTitle: /** @type {string | null} */ (null), infoVersion: /** @type {string | null} */ (null),
    from: /** @type {string | null} */ (null), to: /** @type {string | null} */ (null),
    failOn: /** @type {string | null} */ (null), audience: /** @type {string | null} */ (null),
    /** @type {string[]} the options given, as spelt */
    given: [],
  };
  for (let i = 2; i < argv.length; i++) {
    if (argv[i].startsWith('--') && argv[i] !== '--help') options.given.push(argv[i]);
    // The value of the option at `i`. A missing value, or one that starts
    // with '-', is a usage error: `--out --check` must never write a file
    // named `--check` (the wording is jaren-emit's for the same mistake).
    const value = (message = `${argv[i]} requires a value`) => {
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('-')) throw new Error(message);
      i++;
      return next;
    };
    switch (argv[i]) {
      case '--contract': options.contract = value(); break;
      case '--from': options.from = value(); break;
      case '--to': options.to = value(); break;
      case '--fail-on':
        options.failOn = value('--fail-on needs a value: change classes for diff, lint rules (or all) for lint');
        break;
      case '--audience':
        if (argv[i + 1] !== 'all' && argv[i + 1] !== 'public') throw new Error("--audience is 'all' or 'public'");
        options.audience = value();
        break;
      case '--out': options.out = value(); break;
      case '--check': options.check = true; break;
      case '--lenient': options.lenient = true; break;
      case '--info-title': options.infoTitle = value(); break;
      case '--info-version': options.infoVersion = value(); break;
      case '--help': case '-h': options.help = true; break;
      default:
        if (argv[i].startsWith('-')) throw new Error(`unknown option: ${argv[i]}`);
        if (options.command !== null) throw new Error(`unexpected argument: ${argv[i]}`);
        options.command = argv[i];
    }
  }
  return options;
}

/**
 * Write, or in `--check` mode compare and report. Returns true when the
 * file on disk already matches (the same messages as jaren-emit).
 * @param {string} file
 * @param {string} content
 * @param {boolean} check
 */
function writeOrCheck(file, content, check) {
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  if (existing === content) return true;
  if (check) {
    console.error(existing === null ? `missing: ${file}` : `out of date: ${file}`);
    return false;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  console.log(`wrote ${file}`);
  return true;
}

/**
 * The output file: `--out` itself, or `<out>/<id><extension>` when it is
 * (or is spelled as) a directory.
 * @param {string} out
 * @param {string} id
 * @param {string} extension
 */
function outputFile(out, id, extension) {
  const isDir = out.endsWith('/') || out.endsWith(path.sep)
    || (fs.existsSync(out) && fs.statSync(out).isDirectory());
  return isDir ? path.join(out, id + extension) : out;
}

/**
 * @param {string} message
 * @param {boolean} [usage]
 */
function fail(message, usage = false) {
  console.error(`jaren-contract: ${message}`);
  if (usage) console.error(`\n${USAGE}`);
  process.exit(2);
}

/** The class names `--fail-on` may list. */
const DIFF_CLASSES = ['breaking', 'additive', 'neutral', 'unknown'];

/**
 * Read a contract document — a `.json` file, or a pure module whose
 * `default` (or `contract`) export is the document or a pen builder
 * that emits one — through the suite's one loader (`@jarenjs/json/node`,
 * shared with `jaren-db`): the module is evaluated twice and refused
 * when the two emissions differ. Exit 2 on every refusal, naming the
 * flag and the file.
 * @param {string} file
 * @param {string} what - `contract`, or the diff flag (`--from`, `--to`)
 * @returns {Promise<any>}
 */
async function readDocument(file, what) {
  try {
    return await loadDocument(file, { what, exportName: 'contract' });
  }
  catch (error) {
    fail(/** @type {Error} */ (error).message);
    return null; // unreachable — fail() exits
  }
}

/**
 * The `diff` command: classify the changes and print them; under
 * `--fail-on` exit 1 when a named class is non-empty.
 * @param {ReturnType<typeof parseArgs>} options
 */
async function runDiff(options) {
  if (options.from === null || options.to === null) return fail('diff needs --from <file> and --to <file>', true);
  /** @type {string[]} */
  let failOn = [];
  if (options.failOn !== null) {
    failOn = options.failOn.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
    if (failOn.length === 0) return fail('--fail-on needs at least one change class', true);
    for (const name of failOn) {
      if (!DIFF_CLASSES.includes(name)) return fail(`--fail-on '${name}' is not a change class (${DIFF_CLASSES.join(', ')})`, true);
    }
  }
  const from = await readDocument(options.from, '--from');
  const to = await readDocument(options.to, '--to');
  let diff;
  try {
    diff = diffContracts(from, to, options.audience === null ? undefined : { audience: /** @type {'all' | 'public'} */ (options.audience) });
  }
  catch (error) {
    if (error instanceof ContractCompileError) return fail(`${error.code} ${error.docPath ?? ''} ${error.reason}`);
    throw error;
  }
  process.stdout.write(JSON.stringify(diff, null, 2) + '\n');
  const failing = failOn.filter((name) => diff[/** @type {keyof typeof diff} */ (name)].length > 0);
  if (failing.length > 0) {
    console.error(`diff: ${failing.map((name) => `${diff[/** @type {keyof typeof diff} */ (name)].length} ${name}`).join(', ')} change(s)`);
    // not process.exit: a report longer than the pipe holds is still being written
    process.exitCode = 1;
  }
}

/**
 * The `lint` command: print the findings; under `--fail-on` exit 1 when a
 * named rule (or any, with `all`) has one.
 * @param {ReturnType<typeof parseArgs>} options
 */
async function runLint(options) {
  if (options.contract === null) return fail('lint needs --contract <file>', true);
  /** @type {string[]} */
  let failOn = [];
  if (options.failOn !== null) {
    failOn = options.failOn.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
    if (failOn.length === 0) return fail('--fail-on needs at least one rule', true);
    // every name is checked before `all` expands, so a typo beside it still refuses
    for (const name of failOn) {
      if (name !== 'all' && !LINT_RULES.includes(name)) return fail(`--fail-on '${name}' is not a lint rule (${LINT_RULES.join(', ')}, or all)`, true);
    }
    if (failOn.includes('all')) failOn = [...LINT_RULES];
  }
  const document = await readDocument(options.contract, 'contract');
  let findings;
  try {
    findings = lintContract(document);
  }
  catch (error) {
    if (error instanceof ContractCompileError) return fail(`${error.code} ${error.docPath ?? ''} ${error.reason}`);
    if (error instanceof ContractHostError) return fail(`${error.code} ${error.reason}`);
    throw error;
  }
  process.stdout.write(JSON.stringify(findings, null, 2) + '\n');
  const failing = findings.filter((f) => failOn.includes(f.rule));
  if (failing.length > 0) {
    console.error(`lint: ${failing.length} finding(s): ${[...new Set(failing.map((f) => f.rule))].join(', ')}`);
    process.exitCode = 1;
  }
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv);
  }
  catch (error) {
    return fail(/** @type {Error} */ (error).message, true);
  }
  if (options.help) {
    console.log(USAGE);
    return;
  }
  const allowed = options.command === null ? undefined : COMMAND_OPTIONS[options.command];
  if (allowed !== undefined) {
    const stray = options.given.find((option) => !allowed.includes(option));
    if (stray !== undefined) return fail(`${stray} is not an option of ${options.command} (it reads ${allowed.join(', ')})`, true);
  }
  if (options.command === 'diff') return runDiff(options);
  if (options.command === 'lint') return runLint(options);
  if (options.command === null || !Object.hasOwn(COMMANDS, options.command)) {
    return fail(options.command === null ? 'a command is required' : `unknown command '${options.command}'`, true);
  }
  const command = /** @type {keyof typeof COMMANDS} */ (options.command);
  if (options.contract === null) return fail('--contract <file> is required', true);
  if (options.check && options.out === null) return fail('--check needs --out', true);

  const doc = await readDocument(options.contract, 'contract');
  let rendered;
  try {
    const contract = compileContract(doc);
    switch (command) {
      case 'describe': rendered = JSON.stringify(contract.describe(), null, 2) + '\n'; break;
      case 'public': rendered = JSON.stringify(publicProjection(contract), null, 2) + '\n'; break;
      case 'openapi': {
        /** @type {Record<string, unknown>} */
        const info = {};
        if (options.infoTitle !== null) info.title = options.infoTitle;
        if (options.infoVersion !== null) info.version = options.infoVersion;
        const { document, dropped } = toOpenApi(contract, { info, lenient: options.lenient });
        for (const d of dropped) console.error(`dropped ${d.keyword} at ${d.docPath}: ${d.reason}`);
        rendered = JSON.stringify(document, null, 2) + '\n';
        break;
      }
      // the two emit-edged projections load lazily: diff/describe/public/openapi never touch @jarenjs/emit
      case 'types': rendered = (await import('./project/typescript.js')).toTypeScript(contract); break;
      case 'docs': rendered = (await import('./project/markdown.js')).toMarkdown(contract); break;
    }
    if (options.out === null) {
      process.stdout.write(rendered);
      return;
    }
    const file = outputFile(options.out, contract.id === null ? 'contract' : contract.id, COMMANDS[command].extension);
    if (!writeOrCheck(file, rendered, options.check)) {
      console.error('\nGenerated output is out of date. Run jaren-contract without --check.');
      process.exit(1);
    }
  }
  catch (error) {
    if (error instanceof ContractCompileError) {
      return fail(`${error.code} ${error.docPath ?? ''} ${error.reason}`);
    }
    if (error instanceof ContractHostError) return fail(`${error.code} ${error.reason}`);
    throw error;
  }
}

await main();
