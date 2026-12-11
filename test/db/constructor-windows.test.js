//@ts-check
/**
 * @file Windows and counts over constructors. An object or array constructor
 * yields one item per row, and the engine evaluates the return of every row,
 * so a window or a count may skip the evaluation of the rows it leaves out only
 * where that evaluation cannot raise. The operators the planner accepts are
 * kept as data and proven against the engine here; every other leaf keeps the
 * document in the engine, which raises where a row outside the window would.
 * A window over such a constructor rides in the statement while the
 * constructor itself runs per fetched row (the row residual), and a count is a
 * `COUNT(*)`. Collections and entities, SQLite and PostgreSQL, indexed and not.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';

import { compileJsonQuery } from '@jarenjs/json/query';
import { JarenValidator } from '@jarenjs/validate';
import { openStore, planQuery, reasonId } from '@jarenjs/db';
import { nodeDriver, adaptNodeDatabase } from '@jarenjs/db/node';
import { from } from '@jarenjs/linq';

import * as planner from '../../packages/db/src/plan.js';
import {
  loadGroups, loadRelationGroups, storeForGroup, storeForEntityGroup, runCase, runEntityCase,
} from './oracle/harness.js';
import { onBothEngines, onBothEnginesPhysical } from './query-core-engines.js';
import { liveOracle } from './oracle/replication.js';

const PG_URL = process.env.JAREN_PG_URL;
let schemas = 0;

/**
 * Run `fn` once per available host with a way to open a driver of it: SQLite
 * in memory, and PostgreSQL in schemas of its own (a pool of two, every
 * schema dropped afterwards) when `JAREN_PG_URL` names an endpoint.
 * @param {(host: 'sqlite' | 'postgres', driverOf: () => Promise<any>) => Promise<void>} fn
 */
async function onHosts(fn) {
  await fn('sqlite', async () => nodeDriver());
  if (!PG_URL) return;
  const { default: pg } = await import('pg');
  const { postgresDriver } = await import('@jarenjs/db/postgres');
  const pool = new pg.Pool({ connectionString: PG_URL, max: 2 });
  /** @type {string[]} */
  const made = [];
  try {
    await fn('postgres', async () => {
      const schema = `constructors_${process.pid}_${++schemas}`;
      await pool.query(`CREATE SCHEMA "${schema}"`);
      made.push(schema);
      return postgresDriver(pool, { schema });
    });
  }
  finally {
    for (const schema of made) await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await pool.end();
  }
}

/** What a call answered: its value, or the code it raised. */
async function outcome(/** @type {() => any} */ call) {
  try { return { value: await call() }; }
  catch (error) { return { code: /** @type {any} */ (error).code }; }
}

/** The engine's outcome for a document over raw documents. */
function engineOutcome(/** @type {any} */ query, /** @type {any} */ documents, /** @type {any} */ externals = undefined) {
  try { return { value: compileJsonQuery(query)(structuredClone(documents), externals) }; }
  catch (error) { return { code: /** @type {any} */ (error).code }; }
}

/** The window clause a dialect spells for a limit (or none) and an offset. */
/** Whether a statement ends in the window a case expects: on SQLite an
 * ordering over an indexed integer column reads its window behind the probe
 * for a number past ±(2^53 − 1), which leaves no row when one is there, as
 * the right side of a join onto the probe's row, ordered again outside it;
 * PostgreSQL's over a string an index keys by a prefix reads its window in
 * the prefixes' order, ordered by the strings outside it and flagged where one
 * of them is longer. */
function endsWithWindow(/** @type {string} */ host, /** @type {string} */ sql, /** @type {[number | null, number]} */ [limit, offset]) {
  const bound = limit === null ? (host === 'sqlite' ? '-1' : 'ALL') : String(limit);
  const tail = offset > 0 ? ` OFFSET ${offset}` : '';
  return sql.endsWith(`LIMIT ${bound}${tail}`)
    || (host === 'sqlite' && /^WITH "_jaren_wide".+ < -9007199254740991\) SELECT /.test(sql)
      && sql.includes(` LIMIT CASE WHEN (SELECT "wide" FROM "_jaren_wide") THEN 0 ELSE ${bound} END${tail}) AS "_jaren_window" ON 1 ORDER BY `))
    || (host === 'postgres' && /, MAX\(CASE WHEN char_length\("gx_\w+"\) >= 128 THEN 1 ELSE 0 END\) OVER \(\) AS "_jaren_long" FROM \(SELECT /.test(sql)
      && sql.includes(` LIMIT ${bound}${tail}) AS "rows" ORDER BY `));
}

// ————— the operators, proven against the engine —————

const ABSENT = Symbol('absent');
const NOT_STRINGS = [null, 5, true, ['a'], { k: 1 }];
const NOT_SCALARS = [['a'], [], { k: 1 }, {}];
const NOT_NUMBERS = [null, '5', true, [1], { k: 1 }];

/**
 * For each operator the planner accepts: the shape it is accepted in (an arity of `null` takes any number
 * of operands), the engine's value over operands that conform and over an absent one (`ABSENT` as a value
 * is a member the constructor leaves out), and the operands it raises on.
 * @type {Record<string, { arity: number | null, operand: string, build: (operand: any) => any,
 *   answers: [any, any][], raises: any[] }>}
 */
const PROOFS = {
  '$default': { arity: 2, operand: 'plain', build: (operand) => ({ $default: [operand, 'fallback'] }),
    answers: [[5, 5], ['s', 's'], [null, null], [[1], [1]], [{ k: 1 }, { k: 1 }], [ABSENT, 'fallback']], raises: [] },
  '$upper': { arity: 1, operand: 'string', build: (operand) => ({ $upper: operand }),
    answers: [['aé', 'AÉ'], ['', ''], [ABSENT, '']], raises: NOT_STRINGS },
  '$lower': { arity: 1, operand: 'string', build: (operand) => ({ $lower: operand }),
    answers: [['AÉ', 'aé'], ['', ''], [ABSENT, '']], raises: NOT_STRINGS },
  '$string-length': { arity: 1, operand: 'string', build: (operand) => ({ '$string-length': operand }),
    answers: [['aé', 2], ['', 0], [ABSENT, 0]], raises: NOT_STRINGS },
  '$count': { arity: 1, operand: 'path', build: (operand) => ({ $count: operand }),
    answers: [[5, 1], [null, 1], ['s', 1], [[1, 2], 1], [{ k: 1 }, 1], [ABSENT, 0]], raises: [] },
  '$exists': { arity: 1, operand: 'path', build: (operand) => ({ $exists: operand }),
    answers: [[5, true], [null, true], ['s', true], [[], true], [{}, true], [ABSENT, false]], raises: [] },
  '$concat': { arity: null, operand: 'scalar', build: (operand) => ({ $concat: [operand, '|'] }),
    answers: [['aé', 'aé|'], ['', '|'], [5, '5|'], [0.1, '0.1|'], [1e21, '1e+21|'], [-0, '0|'], [-1.5e-7, '-1.5e-7|'],
      [true, 'true|'], [false, 'false|'], [null, 'null|'], [ABSENT, '|']], raises: NOT_SCALARS },
  '$add': { arity: 2, operand: 'number', build: (operand) => ({ $add: [operand, 0.2] }),
    answers: [[0.1, 0.30000000000000004], [-0, 0.2], [1.7976931348623157e308, 1.7976931348623157e308], [ABSENT, ABSENT]], raises: NOT_NUMBERS },
  '$sub': { arity: 2, operand: 'number', build: (operand) => ({ $sub: [1, operand] }),
    answers: [[3, -2], [1, 0], [-1.7976931348623157e308, 1.7976931348623157e308], [ABSENT, ABSENT]], raises: NOT_NUMBERS },
  '$mul': { arity: 2, operand: 'number', build: (operand) => ({ $mul: [operand, -2] }),
    answers: [[3, -6], [0, -0], [1e308, -Infinity], [ABSENT, ABSENT]], raises: NOT_NUMBERS },
  '$div': { arity: 2, operand: 'number', build: (operand) => ({ $div: [operand, 0] }),
    answers: [[3, Infinity], [-3, -Infinity], [0, NaN], [-0, NaN], [ABSENT, ABSENT]], raises: NOT_NUMBERS },
};

/** One member of one document through the engine: `{ v: <the operator over $it.x> }`. */
function evaluateOver(/** @type {any} */ build, /** @type {any} */ value) {
  const document = value === ABSENT ? {} : { x: value };
  return compileJsonQuery({ $for: { it: '$[*]' }, $return: { v: build('$it.x') } })([document]);
}

describe('the operators a constructor may apply are proven against the engine', () => {
  it('the planner accepts exactly the operators proven here, each with the operand proven', () => {
    assert.deepEqual([...planner.TOTAL_OPERATORS.keys()].sort(), Object.keys(PROOFS).sort());
    for (const [name, rule] of planner.TOTAL_OPERATORS) {
      assert.equal(rule.arity, PROOFS[name].arity, name);
      assert.equal(rule.operand, PROOFS[name].operand, name);
    }
  });

  for (const [name, proof] of Object.entries(PROOFS)) {
    it(`${name}: the engine's value over conforming and absent operands`, () => {
      for (const [value, expected] of proof.answers) {
        const label = `${name} of ${value === ABSENT ? 'an absent member' : JSON.stringify(value)}`;
        assert.deepEqual(evaluateOver(proof.build, value), expected === ABSENT ? {} : { v: expected }, label);
      }
    });

    it(`${name}: ${proof.raises.length === 0 ? 'no operand raises' : 'what the engine raises on is what the operand rule keeps out'}`, () => {
      for (const value of proof.raises) {
        assert.throws(() => evaluateOver(proof.build, value), { code: 'JQ2001' }, `${name} of ${JSON.stringify(value)}`);
      }
      // the operand a rule names is the one that cannot raise: a string operator takes a string member
      // alone, concatenation a scalar, arithmetic a number, and the rules that take any member take values of every kind
      if (['string', 'scalar', 'number'].includes(proof.operand)) assert.ok(proof.raises.length > 0, name);
      else assert.equal(proof.raises.length, 0, name);
    });
  }

  it('$default of two members yields the first member present, and nothing when both are absent', () => {
    const run = (/** @type {any} */ document) => compileJsonQuery(
      { $for: { it: '$[*]' }, $return: { v: { $default: ['$it.x', '$it.y'] } } })([document]);
    assert.deepEqual(run({ x: 1, y: 2 }), { v: 1 });
    assert.deepEqual(run({ y: 2 }), { v: 2 });
    assert.deepEqual(run({ x: null, y: 2 }), { v: null });
    assert.deepEqual(run({}), {});
  });

  it('a path of several items raises where a singular path does not, which is why only a singular path is accepted', () => {
    const several = (/** @type {any} */ build) => compileJsonQuery(
      { $for: { it: '$[*]' }, $return: { v: build('$it.x[*]') } })([{ x: [1, 2] }]);
    assert.throws(() => several((/** @type {any} */ operand) => ({ $default: [operand, 0] })), { code: 'JQ2001' });
    assert.throws(() => several((/** @type {any} */ operand) => operand), { code: 'JQ2001' });
  });
});

describe('a string operand is placed by the schema where the engine reads its path', () => {
  /** Member schemas whose element and member steps the proof reads: tuples, plain and untyped `items`, `contains`, digit names, nesting. */
  const SCHEMAS = /** @type {Record<string, any>} */ ({
    items: { type: 'array', items: { type: 'string' } },
    tuple: { type: 'array', prefixItems: [{ type: 'number' }], items: { type: 'string' } },
    tuple2: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'number' }], items: { type: 'string' } },
    openTail: { type: 'array', prefixItems: [{ type: 'string' }] },
    closedTuple: { type: 'array', prefixItems: [{ type: 'string' }, { type: 'string' }], items: false },
    untypedItems: { items: { type: 'string' } },
    contains: { type: 'array', contains: { type: 'string' } },
    arrayItems: { type: 'array', items: [{ type: 'string' }] },
    digitNames: { properties: { 0: { type: 'string' } } },
    object: { type: 'object', properties: { 0: { type: 'string' }, '-1': { type: 'string' } } },
    nullable: { type: ['array', 'null'], items: { type: 'string' } },
    nested: { type: 'array', items: { type: 'array', items: { type: 'string' } } },
    nestedTuple: { type: 'array', items: { type: 'array', prefixItems: [{ type: 'number' }], items: { type: 'string' } } },
  });
  const PATHS = ['$it.a[0]', '$it.a[1]', '$it.a[2]', '$it.a[-1]', '$it.a[-2]', "$it.a['0']", "$it.a['-1']", '$it.a[0][0]',
    '$it.a[0][1]', '$it.a[0][-1]', '$it.a[-1][0]', '$it.a[-1][-1]', '$it.a.x'];
  /** Values a member may hold: arrays of every length and mix of kinds, nested arrays, objects named like indexes, scalars, null, nothing. */
  const POOL = [ABSENT, null, 5, 's', [], [1], ['s'], [1, 's'], ['s', 1], [1, 's', 't'], ['s', 't'], ['s', 1, 't'], [1, 2, 3],
    [['s']], [[1]], [[1, 's']], [['s', 't']], [[1], ['s']], [['s'], [1]], { 0: 's' }, { 0: 5 }, { '-1': 's' }, { '-1': 5 }, {}, { a: 5 }];
  /** The paths each schema lets a string operator read unevaluated: a negative index counts from the end, which no schema places. */
  const ACCEPTED = /** @type {Record<string, string[]>} */ ({
    items: ['$it.a[0]', '$it.a[1]', '$it.a[2]'],
    tuple: ['$it.a[1]', '$it.a[2]'],
    tuple2: ['$it.a[0]', '$it.a[2]'],
    openTail: ['$it.a[0]'],
    closedTuple: ['$it.a[0]', '$it.a[1]'],
    untypedItems: ['$it.a[0]', '$it.a[1]', '$it.a[2]'],
    contains: [],
    arrayItems: [],
    digitNames: ["$it.a['0']"],
    object: ["$it.a['0']", "$it.a['-1']"],
    nullable: ['$it.a[0]', '$it.a[1]', '$it.a[2]'],
    nested: ['$it.a[0][0]', '$it.a[0][1]'],
    nestedTuple: ['$it.a[0][1]'],
  });

  /** Where a number element sits among strings, concatenation takes it too: every scalar is a string's operand. */
  const SCALAR_ACCEPTED = /** @type {Record<string, string[]>} */ ({
    tuple: ['$it.a[0]', '$it.a[1]', '$it.a[2]'],
    tuple2: ['$it.a[0]', '$it.a[1]', '$it.a[2]'],
    nestedTuple: ['$it.a[0][0]', '$it.a[0][1]'],
  });
  /** The paths arithmetic reads unevaluated: the number elements, and no other. */
  const NUMBER_ACCEPTED = /** @type {Record<string, string[]>} */ ({
    tuple: ['$it.a[0]'],
    tuple2: ['$it.a[1]'],
    nestedTuple: ['$it.a[0][0]'],
  });

  for (const [name, member] of Object.entries(SCHEMAS)) {
    it(`${name}: a path the planner takes as a string raises on no document the schema admits`, () => {
      const check = new JarenValidator().compile(member);
      const conforming = POOL.filter((value) => value === ABSENT || check(value));
      assert.ok(conforming.length >= 4, `${name}: the pool holds documents that conform`);
      const shape = { collection: 'rows', schema: { type: 'object', properties: { a: member } }, columnByCanonical: new Map() };
      /** @type {string[]} */
      const accepted = [];
      for (const path of PATHS) {
        for (const operator of ['$upper', '$lower', '$string-length']) {
          const leaf = { v: { [operator]: path } };
          const counted = planQuery({ $count: { $for: { it: '$[*]' }, $return: leaf } }, shape);
          const windowed = planQuery({ $subsequence: [{ $for: { it: '$[*]' }, $return: leaf }, 0, 1] }, shape);
          assert.equal(counted.mode === 'native', windowed.mode === 'row', `${name} ${operator} ${path}: one proof decides both`);
          if (counted.mode !== 'native') continue;
          if (operator === '$upper') accepted.push(path);
          for (const value of conforming) {
            const document = value === ABSENT ? {} : { a: value };
            assert.doesNotThrow(() => compileJsonQuery({ $for: { it: '$[*]' }, $return: leaf })([document]),
              `${name}: ${operator} of ${path} over ${JSON.stringify(document)}`);
          }
        }
      }
      assert.deepEqual(accepted, ACCEPTED[name], name);
    });

    it(`${name}: a path the planner takes as a scalar or a number raises on no document the schema admits`, () => {
      const check = new JarenValidator().compile(member);
      const conforming = POOL.filter((value) => value === ABSENT || check(value));
      const shape = { collection: 'rows', schema: { type: 'object', properties: { a: member } }, columnByCanonical: new Map() };
      for (const [operator, build, expected] of /** @type {[string, (path: string) => any, string[]][]} */ ([
        ['$concat', (path) => ({ $concat: ['<', path] }), SCALAR_ACCEPTED[name] ?? ACCEPTED[name]],
        ['$add', (path) => ({ $add: [path, 1] }), NUMBER_ACCEPTED[name] ?? []],
        ['$div', (path) => ({ $div: [2, path] }), NUMBER_ACCEPTED[name] ?? []],
      ])) {
        /** @type {string[]} */
        const accepted = [];
        for (const path of PATHS) {
          const leaf = { v: build(path) };
          const counted = planQuery({ $count: { $for: { it: '$[*]' }, $return: leaf } }, shape);
          const windowed = planQuery({ $subsequence: [{ $for: { it: '$[*]' }, $return: leaf }, 0, 1] }, shape);
          assert.equal(counted.mode === 'native', windowed.mode === 'row', `${name} ${operator} ${path}: one proof decides both`);
          if (counted.mode !== 'native') continue;
          accepted.push(path);
          for (const value of conforming) {
            const document = value === ABSENT ? {} : { a: value };
            assert.doesNotThrow(() => compileJsonQuery({ $for: { it: '$[*]' }, $return: leaf })([document]),
              `${name}: ${operator} of ${path} over ${JSON.stringify(document)}`);
          }
        }
        assert.deepEqual(accepted, expected, `${name} ${operator}`);
      }
    });
  }

  it('a negative index through a tuple stays in the engine on a collection and on an entity, on every host', async () => {
    const tuple = { type: 'array', prefixItems: [{ type: 'number' }], items: { type: 'string' } };
    const collection = { $model: '0.1', collections: { rows: { key: null, identity: 'integer', indexes: [{ name: 'by_id', path: '$.id' }],
      schema: { type: 'object', properties: { id: { type: 'string' }, a: tuple } } } } };
    // the last element of [5] is its prefix item, a number: `$upper` raises there, in a row the window never reaches
    const documents = [{ id: 'r1', a: [1, 'y'] }, { id: 'r2', a: [5] }, { id: 'r3', a: [2, 'p', 'q'] }, { id: 'r4' }];
    const windowOver = (/** @type {string} */ path) => ({ $subsequence: [{ $for: { it: '$[*]' }, $orderby: ['$it.id'],
      $return: { id: '$it.id', u: { $upper: path } } }, 0, 1] });
    const countOver = (/** @type {string} */ path) => ({ $count: { $for: { it: '$[*]' }, $return: { u: { $upper: path } } } });
    await onBothEngines(collection, async (store, host) => {
      const rows = store.collection('rows');
      for (const document of documents) await rows.insert(document);
      for (const [path, mode, raises] of /** @type {[string, [string, string], boolean][]} */ ([
        ['$it.a[-1]', ['set', 'set'], true], ['$it.a[0]', ['set', 'set'], true], ['$it.a[1]', ['row', 'native'], false]])) {
        for (const [query, expected] of /** @type {[any, string][]} */ ([[windowOver(path), mode[0]], [countOver(path), mode[1]]])) {
          const label = `${host}: ${JSON.stringify(query)}`;
          assert.equal((await rows.explain(query)).mode, expected, label);
          const engine = engineOutcome(query, documents);
          assert.equal(engine.code, raises ? 'JQ2001' : undefined, label);
          assert.deepEqual(await outcome(() => rows.execute(query)), engine, label);
        }
      }
    });
    const entity = { $model: '0.1', entities: { B: { schema: { type: 'object', required: ['id'], properties: {
      id: { type: 'integer', 'x-entity': { key: true } }, p: tuple } } } } };
    await onBothEngines(entity, async (store, host) => {
      for (const document of [{ id: 1, p: [1, 'y'] }, { id: 2, p: [5] }, { id: 3 }]) await store.entity('B').create(document);
      for (const [path, mode, raises] of /** @type {[string, string, boolean][]} */ ([
        ['$b.p[-1]', 'set', true], ['$b.p[0]', 'set', true], ['$b.p[1]', 'native', false]])) {
        const query = { $count: { $for: { b: '$.B[*]' }, $return: [{ $upper: path }] } };
        const label = `${host}: ${path}`;
        assert.equal((await store.explain(query)).mode, mode, label);
        const engine = await outcome(() => store.execute(query, { pushdown: false }));
        assert.equal(engine.code, raises ? 'JQ2001' : undefined, label);
        assert.deepEqual(await outcome(() => store.execute(query)), engine, label);
      }
    });
  });
});

// ————— collections: the corpus groups, case by case —————

/**
 * What the planner does with each case of a group: `rows` the window a row plan carries in its statement
 * (`[limit, offset]`), `counts` the cases that plan a native `COUNT(*)`, `kept` the cases that stay in the
 * engine with the first reason they name and the code the engine raises, when it does.
 * @typedef {{ rows: Map<string, [number | null, number]>, counts: Set<string>,
 *   kept: Map<string, { reason: string, raises?: string }> }} Expectations
 */

/** @type {Expectations} */
const CONSTRUCTOR_WINDOWS = {
  rows: new Map(/** @type {[string, [number | null, number]][]} */ ([
    ['a window over a default constructor', [3, 1]],
    ['a window over upper-cased members', [3, 2]],
    ['a window over lower-cased members and lengths', [4, 0]],
    ['a window over counts and presence tests', [4, 3]],
    ['a window over a descending order with absent keys greatest', [3, 1]],
    ['a window over a number order, absent keys least', [5, 1]],
    ['an offset window with no limit', [null, 4]],
    ['nested windows compose over a constructor', [2, 3]],
    ['an empty window over a constructor', [0, 0]],
    ['a window past the last row', [5, 50]],
    ['a window over a filter and a constructor', [3, 1]],
    ['a window over an external bound and a constructor', [2, 0]],
    ['an unordered window follows insertion order', [3, 2]],
    ['a window over an array constructor', [4, 1]],
    ['a window of one over an array constructor', [1, 2]],
    ['a window of one over an array constructor of absent members', [1, 5]],
    ['a window of one over an object constructor of absent members', [1, 5]],
    ['a window over a nested constructor', [3, 2]],
    ['a window over a default of two members', [6, 0]],
    ['a window over literals beside an operator', [3, 1]],
    ['a window over an operator on a nested string member', [10, 0]],
    ['a window over an operator on an array element', [10, 0]],
    ['a window over the document beside an operator', [2, 1]],
    ['a window over a constructor ordered by a string member', [4, 2]],
    ['a window over a constructor with an empty member name', [2, 1]],
    ['a window over an arithmetic leaf', [3, 1]],
    ['a window over a concatenation', [3, 1]],
  ])),
  counts: new Set([
    'a count of a default constructor',
    'a count of an upper constructor under a filter',
    'a count of an array constructor of operators',
    'a count of an ordered constructor',
    'a count of a constructor over an empty selection',
    'a count of a constructor of counts and presence tests',
    'a count of a constructor under an external bound',
    'a count of a constructor over the document beside an operator',
  ]),
  kept: new Map([
    ['a window over a count of a path that expands', { reason: 'flwor.projection' }],
    ['an upper-case of a member that may be null raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a count of an upper-case of a member that may be null', { reason: 'plan.countProjection', raises: 'JQ2001' }],
    ['an upper-case of an integer member raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['an upper-case of an untyped member raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a length of an untyped member raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a count of an upper-case of a number literal', { reason: 'plan.countProjection', raises: 'JQ2001' }],
    ['a count of an upper-case of a string literal', { reason: 'plan.countProjection' }],
    ['a count of a length of an untyped member', { reason: 'plan.countProjection', raises: 'JQ2001' }],
    ['an object member of several items raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a count of a constructor with a member of several items', { reason: 'plan.countProjection', raises: 'JQ2001' }],
    ['a default over a path of several items raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a default over an operator is no leaf', { reason: 'flwor.projection' }],
    ['an operator on an operator is no leaf', { reason: 'flwor.projection' }],
    ['an operator at the root of the return is no constructor', { reason: 'plan.countProjection' }],
    ['an operator at the root of the return under a window', { reason: 'flwor.projection' }],
    ['an external in a constructor stays in the engine', { reason: 'flwor.projection' }],
    ['a key that may be null cannot order the window', { reason: 'flwor.orderPath', raises: 'JQ2005' }],
  ]),
};

/** @type {Expectations} */
const CONSTRUCTOR_OPERATORS = {
  rows: new Map(/** @type {[string, [number | null, number]][]} */ ([
    ['a window over a concatenation of a string, a literal and an integer', [3, 1]],
    ['a window over a concatenation of a boolean, a nullable string and a float', [4, 0]],
    ['a window over a concatenation of scalar literals', [2, 2]],
    ['a window over an empty concatenation', [3, 0]],
    ['a window over a concatenation of members of mixed scalars and nullable numbers', [4, 3]],
    ['a window over a concatenation of tuple elements', [5, 0]],
    ['a window over a sum of two numeric members', [4, 1]],
    ['a window over a difference from a literal', [8, 0]],
    ['a window over a product that overflows to infinity', [3, 4]],
    ['a window over a quotient by a literal', [3, 2]],
    ['a window over arithmetic of a number element of a tuple', [4, 0]],
    ['a window over a reshape of arithmetic and concatenation', [3, 1]],
    ['a window over an array constructor of a sum and a concatenation', [6, 0]],
    ['a window over a filter and arithmetic', [2, 0]],
  ])),
  counts: new Set([
    'a count of a concatenation constructor',
    'a count of an arithmetic constructor under a filter',
    'a count of an array constructor of arithmetic',
  ]),
  kept: new Map([
    ['a concatenation of an untyped member raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a concatenation of a member that may be an object raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a concatenation of an array member raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a concatenation of a quoted array raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    // a tuple's last element may be one of its prefix items, which a schema cannot place from the end
    ['a concatenation of the last element of a tuple stays in the engine', { reason: 'flwor.projection' }],
    ['a concatenation over a nested operator stays in the engine', { reason: 'flwor.projection' }],
    ['a sum of a member that may be null raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a sum of a string member raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a sum of a member of mixed scalars raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a sum with a string literal raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a sum with a null literal raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a sum of a boolean member raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a product of an element of a tuple of strings raises past the window', { reason: 'flwor.projection', raises: 'JQ2001' }],
    // an integer division raises on a zero divisor
    ['an integer division stays in the engine', { reason: 'flwor.projection' }],
    ['a bare concatenation at the root of the return under a window', { reason: 'flwor.projection' }],
    ['a count of a concatenation of an untyped member', { reason: 'plan.countProjection', raises: 'JQ2001' }],
    ['a count of a sum of a member that may be null', { reason: 'plan.countProjection', raises: 'JQ2001' }],
  ]),
};

/** @type {Expectations} */
const CONSTRUCTOR_LEAVES = {
  rows: new Map(/** @type {[string, [number | null, number]][]} */ ([
    ['an upper-case of a string member', [1, 0]],
    ['an upper-case of a member under a name that reads as an index', [1, 0]],
    ['an upper-case of an index into an array of strings', [1, 0]],
    ['an upper-case of a member of an object that may be null', [1, 0]],
    ['an upper-case of a member of the first element of an array of objects', [1, 0]],
    ['a length of a string member', [1, 0]],
    ['a presence test of a name that reads as an index', [1, 0]],
    ['a count of an index into a container with no items', [1, 0]],
    ['a default of an index into a container with no items', [1, 0]],
    ['an upper-case of an element past the prefix of a tuple', [1, 0]],
    ['a presence test of the last element of a tuple', [1, 0]],
  ])),
  counts: new Set([
    'a count of upper-cases of a name that reads as an index',
    'a count of upper-cases of an index into an array of strings',
    'a count of lengths of a member of an object that may be null',
    'a count of upper-cases of an element past the prefix of a tuple',
  ]),
  kept: new Map([
    // a tuple's last element may be one of its prefix items, which a schema cannot place from the end
    ['an upper-case of the last element of a tuple', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['an upper-case of the first element of a tuple', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['an upper-case of the last element of an array of strings', { reason: 'flwor.projection' }],
    ['an upper-case of an element of an array that only contains a string', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a count of upper-cases of the last element of a tuple', { reason: 'plan.countProjection', raises: 'JQ2001' }],
    ['a count of upper-cases of the last element of an array of strings', { reason: 'plan.countProjection' }],
    ['a count of upper-cases of an element of an array that only contains a string', { reason: 'plan.countProjection', raises: 'JQ2001' }],
    ['an upper-case of a member of two types', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['an upper-case of an index into a container with no items', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['an upper-case of a name that reads as an index in a container with no properties', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['an upper-case of a name over an array of objects', { reason: 'flwor.projection' }],
    ['a length of a member of two types', { reason: 'flwor.projection', raises: 'JQ2001' }],
    ['a count of upper-cases of an index into a container with no items', { reason: 'plan.countProjection', raises: 'JQ2001' }],
    ['a count of upper-cases of a name that reads as an index in a container with no properties', { reason: 'plan.countProjection', raises: 'JQ2001' }],
    ['a count of upper-cases of a member of two types', { reason: 'plan.countProjection', raises: 'JQ2001' }],
  ]),
};

/**
 * Every case of a collection group on every host and both sides: the plan the tables name, the statement it
 * emits, the answer the engine gives (or the code it raises), natively and with pushdown off, and strict mode.
 * @param {string} name
 * @param {Expectations} expected
 */
function collectionGroup(name, expected) {
  it(`${name}: every case is named once, and the engine raises where a row past the window would`, () => {
    const group = loadGroups().find((entry) => entry.group === name);
    assert.ok(group, name);
    for (const kase of group.cases) {
      const listed = [expected.rows.has(kase.name), expected.counts.has(kase.name), expected.kept.has(kase.name)];
      assert.equal(listed.filter(Boolean).length, 1, `'${kase.name}' is in exactly one table`);
      const raises = expected.kept.get(kase.name)?.raises;
      const engine = engineOutcome(kase.query, group.documents, kase.externals);
      assert.equal(engine.code, raises, `'${kase.name}': the engine ${raises ? `raises ${raises}` : 'answers'}`);
    }
    const names = new Set(group.cases.map((/** @type {any} */ kase) => kase.name));
    for (const listed of [...expected.rows.keys(), ...expected.counts, ...expected.kept.keys()]) {
      assert.ok(names.has(listed), `'${listed}' is a case of the group`);
    }
  });

  it(`${name}: the plans, statements and answers on every host, indexed and unindexed`, async () => {
    const group = loadGroups().find((entry) => entry.group === name);
    assert.ok(group, name);
    await onHosts(async (host, driverOf) => {
      for (const side of /** @type {const} */ (['indexed', 'unindexed'])) {
        const { store, collection } = await storeForGroup(group, await driverOf(), side);
        try {
          for (const kase of group.cases) {
            const label = `${host} ${side}: ${kase.name}`;
            const options = { externals: kase.externals };
            const explained = await collection.explain(kase.query, options);
            const window = expected.rows.get(kase.name);
            const kept = expected.kept.get(kase.name);
            const strict = () => Promise.resolve().then(() => collection.execute(kase.query, { ...options, strict: true }));
            if (window !== undefined) {
              assert.equal(explained.mode, 'row', label);
              assert.ok(endsWithWindow(host, explained.sql, window), `${label}: ${explained.sql}`);
              assert.equal(reasonId(explained.residual.reasons[0].reason), 'flwor.projection', label);
              assert.ok(explained.residual.reasons.every((/** @type {any} */ entry) => reasonId(entry.reason) !== null), label);
              assert.equal(explained.streaming, 'row', label);
              await assert.rejects(strict, { code: 'JD0010' }, label);
            }
            else if (expected.counts.has(kase.name)) {
              assert.equal(explained.mode, 'native', label);
              assert.match(explained.sql, /^SELECT COUNT\(\*\) AS "value" FROM /, label);
              assert.equal(explained.residual, null, label);
              assert.deepEqual(await strict(), engineOutcome(kase.query, group.documents, kase.externals).value, label);
            }
            else {
              assert.equal(explained.mode, 'set', label);
              const reasons = explained.residual.reasons.map((/** @type {any} */ entry) => reasonId(entry.reason));
              assert.ok(reasons.every((/** @type {string | null} */ id) => id !== null), `${label}: ${JSON.stringify(reasons)}`);
              assert.equal(reasons[0], kept?.reason, label);
              await assert.rejects(strict, { code: 'JD0010' }, label);
            }
            if (kept?.raises !== undefined) {
              await assert.rejects(Promise.resolve().then(() => collection.execute(kase.query, options)), { code: kept.raises }, label);
            }
            assert.equal(await runCase(collection, group.documents, kase, 'native'), null, label);
            assert.equal(await runCase(collection, group.documents, kase, 'residual'), null, label);
          }
        }
        finally { await store.close(); }
      }
    });
  });
}

describe('collections: windows and counts over constructors', () => {
  collectionGroup('windows and counts over constructors', CONSTRUCTOR_WINDOWS);
});

describe('collections: concatenation and arithmetic over scalar and numeric members', () => {
  collectionGroup('constructor operators over scalars and numbers', CONSTRUCTOR_OPERATORS);
});

describe('collections: the leaves of a constructor over unions and open containers', () => {
  collectionGroup('constructor leaves over unions and open containers', CONSTRUCTOR_LEAVES);
});

describe('collections: a window or a count stays in the engine where a conjunct runs as a registered function', () => {
  // the database stops evaluating a registered function once the window is full, as an ordered index lets it, or
  // once a cheaper conjunct has refused the row, as an index on the member lets a count; the engine evaluates the
  // conjunct on every row and raises on the one that cannot be uppercased
  const returned = { id: '$it.id', s: { $upper: '$it.s' } };
  const QUERIES = /** @type {[string, any][]} */ ([
    ['a window past the row the conjunct raises on', { $subsequence: [{ $for: { it: '$[*]' },
      $where: { $eq: [{ $upper: '$it.u' }, 'X'] }, $orderby: ['$it.id'], $return: returned }, 0, 1] }],
    ['a count beside a conjunct an index refuses first', { $count: { $for: { it: '$[*]' },
      $where: { $and: [{ $eq: [{ $upper: '$it.n' }, 'X'] }, { $eq: ['$it.id', 'none'] }] }, $return: returned } }],
  ]);

  it('raises the engine\'s code from a row the conjunct reaches, with and without the index', async () => {
    const group = loadGroups().find((entry) => entry.group === 'windows and counts over constructors');
    assert.ok(group);
    await onHosts(async (host, driverOf) => {
      for (const side of /** @type {const} */ (['indexed', 'unindexed'])) {
        const { store, collection } = await storeForGroup(group, await driverOf(), side);
        try {
          for (const [name, query] of QUERIES) {
            const label = `${host} ${side}: ${name}`;
            assert.deepEqual(engineOutcome(query, group.documents), { code: 'JQ2001' }, label);
            const explained = await collection.explain(query);
            assert.equal(explained.mode, 'set', label);
            // the hatch takes the conjunct on SQLite, and a window's selection keeps it (the count fetches the
            // whole collection); PostgreSQL registers no function and names the operand
            assert.equal(explained.udfs.length, host === 'sqlite' && query.$count === undefined ? 1 : 0, label);
            // the cause is named first: the function on SQLite, the operand it could not translate on PostgreSQL
            assert.equal(reasonId(explained.residual.reasons[0].reason),
              host === 'postgres' ? 'predicate.operands' : 'plan.registeredFunction', label);
            if (host === 'sqlite' && query.$count === undefined) {
              assert.equal(reasonId(explained.residual.reasons[1].reason), 'flwor.projection', label);
            }
            await assert.rejects(Promise.resolve().then(() => collection.execute(query, { strict: true })),
              { code: 'JD0010', message: /registered function|translate/ }, label);
            assert.deepEqual(await outcome(() => collection.execute(query)), { code: 'JQ2001' }, label);
          }
        }
        finally { await store.close(); }
      }
    });
  });
});

// ————— what the driver fetches —————

/** A collection of `count` documents behind a driver that counts the rows its reads return. */
async function countedCollection(/** @type {number} */ count) {
  const raw = new DatabaseSync(':memory:');
  let fetched = 0;
  const reading = (/** @type {string} */ sql) => /^\s*(SELECT|WITH)\b/i.test(sql);
  const db = await adaptNodeDatabase({
    exec: (sql) => raw.exec(sql), close: () => raw.close(),
    prepare: (sql) => {
      const statement = raw.prepare(sql);
      const counted = (/** @type {any} */ value) => {
        if (reading(sql)) fetched += Array.isArray(value) ? value.length : value === undefined ? 0 : 1;
        return value;
      };
      return {
        iterate: (/** @type {any[]} */ ...args) => (function* () {
          for (const row of statement.iterate(...args)) {
            if (reading(sql)) fetched++;
            yield row;
          }
        })(),
        all: (/** @type {any[]} */ ...args) => counted(statement.all(...args)),
        get: (/** @type {any[]} */ ...args) => counted(statement.get(...args)),
        run: (/** @type {any[]} */ ...args) => statement.run(...args),
      };
    },
  });
  const store = await openStore({
    $model: '0.1',
    collections: { rows: { key: null, identity: 'integer', indexes: [{ name: 'by_id', path: '$.id' }],
      schema: { type: 'object', properties: { id: { type: 'string' }, s: { type: 'string' }, n: { type: 'integer' } } } } },
  }, { driver: { ...nodeDriver(), open: async () => db } });
  const documents = Array.from({ length: count }, (_, i) => ({ id: `p${String(i).padStart(4, '0')}`, s: `name-${i % 97}`, n: i }));
  for (const document of documents) await store.collection('rows').insert(document);
  return { store, collection: store.collection('rows'), documents, fetched: () => fetched, reset: () => { fetched = 0; } };
}

describe('a window over a constructor fetches the rows of the window', () => {
  const capture = (/** @type {any[]} */ documents) => from(documents).orderBy((p) => p.id)
    .select((p) => ({ id: p.id, s: p.s.upper() })).skip(10).take(5).toDocument();

  it('select().skip().take() with an operator plans a row with the window in its statement and fetches five rows of two hundred', async () => {
    const { store, collection, documents, fetched, reset } = await countedCollection(200);
    try {
      const document = capture(documents);
      assert.deepEqual(document, { $subsequence: [{ $subsequence: [{ $for: { it: ['$[*]'] }, $orderby: { $key: '$it.id' },
        $return: { id: '$it.id', s: { $upper: '$it.s' } } }, 10] }, 0, 5] });
      const explained = await collection.explain(document);
      assert.equal(explained.mode, 'row');
      assert.ok(explained.sql.endsWith('LIMIT 5 OFFSET 10'), explained.sql);
      assert.deepEqual(explained.residualProjection, { id: '$it.id', s: { $upper: '$it.s' } });
      reset();
      const answer = await collection.execute(document);
      assert.equal(fetched(), 5);
      assert.deepEqual(answer, compileJsonQuery(document)(documents));
      assert.deepEqual(answer.map((/** @type {any} */ item) => item.s), ['NAME-10', 'NAME-11', 'NAME-12', 'NAME-13', 'NAME-14']);
      // the same chain with plain members was native, and fetches the same rows
      reset();
      await collection.execute(from(documents).orderBy((p) => p.id).select((p) => ({ id: p.id, s: p.s })).skip(10).take(5).toDocument());
      assert.equal(fetched(), 5);
    }
    finally { await store.close(); }
  });

  it('the chain run through the collection provider is the same five rows', async () => {
    const { fromAsync } = await import('@jarenjs/linq');
    const { store, collection, documents, fetched, reset } = await countedCollection(200);
    try {
      reset();
      const answer = await fromAsync(collection).orderBy((p) => p.id)
        .select((p) => ({ id: p.id, s: p.s.upper() })).skip(10).take(5).toArray();
      assert.equal(fetched(), 5);
      assert.deepEqual(answer, from(documents).orderBy((p) => p.id).select((p) => ({ id: p.id, s: p.s.upper() })).skip(10).take(5).toArray());
    }
    finally { await store.close(); }
  });

  it('a cursor over the window pulls the five rows and no more', async () => {
    const { store, collection, documents, fetched, reset } = await countedCollection(200);
    try {
      const document = capture(documents);
      const explained = await collection.explain(document);
      assert.equal(explained.streaming, 'row');
      assert.equal(explained.barrier, null);
      reset();
      const items = [];
      for await (const item of collection.query(document)) items.push(item);
      assert.equal(fetched(), 5);
      assert.deepEqual(items, compileJsonQuery(document)(documents));
    }
    finally { await store.close(); }
  });

  it('a cursor over the window answers the engine\'s items on every host', async () => {
    const group = loadGroups().find((entry) => entry.group === 'windows and counts over constructors');
    assert.ok(group);
    await onHosts(async (host, driverOf) => {
      const { store, collection } = await storeForGroup(group, await driverOf(), 'indexed');
      try {
        for (const name of ['a window over upper-cased members', 'a window over a nested constructor', 'an offset window with no limit']) {
          const kase = group.cases.find((/** @type {any} */ entry) => entry.name === name);
          assert.equal((await collection.explain(kase.query)).streaming, 'row', `${host}: ${name}`);
          const items = [];
          for await (const item of collection.query(kase.query)) items.push(item);
          const expected = engineOutcome(kase.query, group.documents).value;
          assert.deepEqual(items, Array.isArray(expected) ? expected : [expected], `${host}: ${name}`);
        }
      }
      finally { await store.close(); }
    });
  });

  it('a count of the constructor reads one row, the count, of two hundred', async () => {
    const { store, collection, documents, fetched, reset } = await countedCollection(200);
    try {
      const document = { $count: { $for: { it: '$[*]' }, $where: { $ge: ['$it.n', 50] },
        $return: { id: '$it.id', s: { $upper: '$it.s' } } } };
      const explained = await collection.explain(document);
      assert.equal(explained.mode, 'native');
      assert.match(explained.sql, /^SELECT COUNT\(\*\) AS "value" FROM /);
      reset();
      assert.equal(await collection.execute(document), 150);
      assert.equal(fetched(), 1);
      assert.equal(await collection.execute(document, { strict: true }), compileJsonQuery(document)(documents));
    }
    finally { await store.close(); }
  });

  it('the same count over a constructor that can raise reads every row, and so does a window over it', async () => {
    const { store, collection, documents, fetched, reset } = await countedCollection(200);
    try {
      // a remainder raises on a zero divisor
      const counted = { $count: { $for: { it: '$[*]' }, $return: { id: '$it.id', v: { $mod: ['$it.n', 7] } } } };
      const windowed = { $subsequence: [{ $for: { it: '$[*]' }, $orderby: ['$it.id'], $return: { id: '$it.id', v: { $mod: ['$it.n', 7] } } }, 10, 5] };
      for (const document of [counted, windowed]) {
        assert.equal((await collection.explain(document)).mode, 'set');
        reset();
        assert.deepEqual(await collection.execute(document), compileJsonQuery(document)(documents));
        assert.equal(fetched(), 200);
      }
    }
    finally { await store.close(); }
  });

  it('a profile bounds the rows of the window and the one row of the count, not the collection', async () => {
    const { store, collection, documents } = await countedCollection(50);
    try {
      const document = capture(documents);
      const profile = { maxRows: 8 };
      assert.deepEqual(await collection.execute(document, { profile }), compileJsonQuery(document)(documents));
      // the engine path fetches every candidate and crosses the bound
      await assert.rejects(Promise.resolve().then(() => collection.execute(document, { profile, pushdown: false })), { code: 'JD2007' });
      // a window wider than the bound crosses it, as the native window over plain members does
      const wide = { $subsequence: [document.$subsequence[0], 0, 20] };
      await assert.rejects(Promise.resolve().then(() => collection.execute(wide, { profile })), { code: 'JD2007' });
      const counted = { $count: { $for: { it: '$[*]' }, $return: { id: '$it.id', s: { $upper: '$it.s' } } } };
      assert.equal(await collection.execute(counted, { profile }), 50);
      await assert.rejects(Promise.resolve().then(() => collection.execute(counted, { profile, pushdown: false })), { code: 'JD2007' });
    }
    finally { await store.close(); }
  });

  it('a profile\'s engine limits bound what the engine still evaluates: a window\'s rows each alone, and no count', async () => {
    const { store, collection, documents } = await countedCollection(40);
    try {
      const window = { $subsequence: [{ $for: { it: '$[*]' }, $orderby: ['$it.id'],
        $return: { id: '$it.id', u: { $upper: '$it.s' } } }, 0, 10] };
      const counted = { $count: { $for: { it: '$[*]' }, $return: { id: '$it.id', u: { $upper: '$it.s' } } } };
      for (const limits of [{ resultItems: 3 }, { sequenceItems: 3 }, { steps: 20 }]) {
        const profile = { maxRows: 1000, limits };
        const label = JSON.stringify(limits);
        assert.deepEqual(await collection.execute(window, { profile }), compileJsonQuery(window)(documents), label);
        assert.equal(await collection.execute(counted, { profile }), 40, label);
        // the engine path is held to them, with the engine's own code
        await assert.rejects(Promise.resolve().then(() => collection.execute(window, { profile, pushdown: false })),
          { code: 'JQ2009' }, label);
      }
    }
    finally { await store.close(); }
  });

  it('an operator that raises on a row outside the window still raises: the document stays in the engine', async () => {
    const { store, collection, documents } = await countedCollection(20);
    try {
      // `n` is an integer member, which `$upper` raises on in every row, those outside the window included
      const document = { $subsequence: [{ $for: { it: '$[*]' }, $orderby: ['$it.id'], $return: { id: '$it.id', v: { $upper: '$it.n' } } }, 0, 2] };
      assert.equal((await collection.explain(document)).mode, 'set');
      await assert.rejects(Promise.resolve().then(() => collection.execute(document)), { code: 'JQ2001' });
      assert.throws(() => compileJsonQuery(document)(documents), { code: 'JQ2001' });
    }
    finally { await store.close(); }
  });
});

describe('a live count over a constructor of operators', () => {
  const model = { $model: '0.1', collections: { rows: { key: '/id',
    schema: { type: 'object', properties: { id: { type: 'string' }, s: { type: 'string' } } } } } };
  const OPERATORS = [{ $count: { $for: { it: '$[*]' }, $return: { id: '$it.id', u: { $upper: '$it.s' } } } }];
  const MEMBERS = [{ $count: { $for: { it: '$[*]' }, $return: { id: '$it.id', s: '$it.s' } } }];
  const BARE = [{ $count: { $for: { it: '$[*]' }, $return: '$it' } }];
  const fill = (/** @type {any} */ store, /** @type {number} */ count) => store.transaction(async (/** @type {any} */ tx) => {
    for (let i = 0; i < count; i++) await tx.collection('rows').put({ id: `r${i}`, s: `s${i % 7}` });
  });

  it('re-runs its one statement, so no number of rows refuses it and an incremental mode is refused', async () => {
    const store = await openStore(model, { driver: nodeDriver(), capture: true, live: { maxMaintained: 5 } });
    try {
      await fill(store, 12);
      const rows = store.collection('rows');
      const live = await rows.live(OPERATORS, { mode: 'auto' });
      assert.equal(live.mode.strategy, 'rerun');
      const oracle = liveOracle(live, () => rows.execute(OPERATORS));
      await oracle.check();
      assert.deepEqual(live.result.rows, [12]);
      await rows.put({ id: 'extra', s: 'z' });
      await oracle.check();
      assert.deepEqual(live.result.rows, [13]);
      oracle.close();
      live.close();
      await assert.rejects(Promise.resolve().then(() => rows.live(OPERATORS, { mode: 'incremental' })), { code: 'JD0051' });
      // a count of the bare binding or of a constructor of member paths is still a maintained accumulator, and still bounded
      for (const document of [BARE, MEMBERS]) {
        await assert.rejects(Promise.resolve().then(() => rows.live(document, { mode: 'auto' })), { code: 'JD2060' });
      }
    }
    finally { await store.close(); }
  });

  it('registers over the default bound of ten thousand maintained rows', async () => {
    const store = await openStore(model, { driver: nodeDriver(), capture: true });
    try {
      await fill(store, 10001);
      const live = await store.collection('rows').live(OPERATORS, { mode: 'auto' });
      assert.equal(live.mode.strategy, 'rerun');
      assert.deepEqual(live.result.rows, [10001]);
      live.close();
    }
    finally { await store.close(); }
  });
});

describe('a document that violates its schema is outside the proof', () => {
  // inserts are unvalidated without a `compileSchema` hook: the operator raises on the row the statement never reads
  const model = { $model: '0.1', collections: { rows: { key: null, identity: 'integer',
    schema: { type: 'object', properties: { id: { type: 'string' }, s: { type: 'string' } } } } } };

  it('the window and the count answer where the engine raises on a row they leave unread, and raise on a row they read', async () => {
    await onBothEngines(model, async (store, host) => {
      const rows = store.collection('rows');
      for (const document of [{ id: 'a', s: 'x' }, { id: 'b', s: 5 }, { id: 'c', s: 'z' }]) await rows.insert(document);
      const window = (/** @type {number} */ start) => ({ $subsequence: [{ $for: { it: '$[*]' }, $orderby: ['$it.id'],
        $return: { id: '$it.id', v: { $upper: '$it.s' } } }, start, 1] });
      const counted = { $count: { $for: { it: '$[*]' }, $return: { v: { $upper: '$it.s' } } } };
      assert.deepEqual(await rows.execute(window(0)), { id: 'a', v: 'X' }, host);
      await assert.rejects(Promise.resolve().then(() => rows.execute(window(0), { pushdown: false })), { code: 'JQ2001' }, host);
      await assert.rejects(Promise.resolve().then(() => rows.execute(window(1))), { code: 'JQ2001' }, host);
      assert.equal(await rows.execute(counted), 3, host);
      await assert.rejects(Promise.resolve().then(() => rows.execute(counted, { pushdown: false })), { code: 'JQ2001' }, host);
    });
  });
});

// ————— entities —————

/**
 * @type {{ counts: Set<string>, kept: Map<string, { reason: string, raises?: string }>, native: Set<string>,
 *   row: Set<string> }}
 */
const ENTITY_COUNTS = {
  counts: new Set([
    'a count of an upper constructor',
    'a count of an ordered constructor under a filter',
    'a count of an array constructor of presence tests',
    'a count of a constructor over a document member',
    'a count of a constructor over a join',
    'a count of a constructor beside a hop count',
    'a count of a constructor over no rows',
    'a count of a constructor of literals and an operator',
    'a count of an upper-case of an element past the prefix of a tuple',
    'a count of an arithmetic leaf',
    'a count of a concatenation of a nullable member and an integer',
    'a count of a concatenation of a document member',
    'a count of a product of a number member',
  ]),
  kept: new Map([
    // the last element of a short tuple is one of its prefix items, a number
    ['a count of an upper-case of the last element of a tuple', { reason: 'entity.projection', raises: 'JQ2001' }],
    ['a count of an upper-case of the first element of a tuple', { reason: 'entity.projection', raises: 'JQ2001' }],
    ['a count of an upper-case of a nullable member', { reason: 'entity.projection' }],
    ['a count of an upper-case of an integer member', { reason: 'entity.projection', raises: 'JQ2001' }],
    // a hop read as a value that does not cover the related key can reach several rows, which the engine raises on
    ['a count of a constructor with a hop that can reach several rows', { reason: 'entity.hopValue', raises: 'JQ2001' }],
    ['a count of an operator at the root of the return', { reason: 'entity.projection' }],
    ['a count of an operator over a nested operator', { reason: 'entity.projection' }],
    ['a count of a sum of a string member', { reason: 'entity.projection', raises: 'JQ2001' }],
    ['a count of a concatenation of an object member', { reason: 'entity.projection', raises: 'JQ2001' }],
  ]),
  native: new Set(['a window over a member projection is native']),
  // the statement fetches and windows the rows, and the engine runs the return over each
  row: new Set([
    'a window over an operator projection runs per fetched row',
    'an offset window over an operator projection runs per fetched row',
  ]),
};

describe('entities: a count over a constructor', () => {
  it('every case is named once, and the engine raises where a row would', () => {
    const group = loadRelationGroups().find((entry) => entry.group === 'entity counts over constructors');
    assert.ok(group);
    for (const kase of group.cases) {
      const listed = [ENTITY_COUNTS.counts.has(kase.name), ENTITY_COUNTS.kept.has(kase.name),
        ENTITY_COUNTS.native.has(kase.name), ENTITY_COUNTS.row.has(kase.name)];
      assert.equal(listed.filter(Boolean).length, 1, `'${kase.name}' is in exactly one table`);
      assert.equal(engineOutcome(kase.query, group.documents).code, ENTITY_COUNTS.kept.get(kase.name)?.raises, kase.name);
    }
  });

  it('the plans, statements and answers on every host, indexed and unindexed', async () => {
    const group = loadRelationGroups().find((entry) => entry.group === 'entity counts over constructors');
    assert.ok(group);
    await onHosts(async (host, driverOf) => {
      for (const side of /** @type {const} */ (['indexed', 'unindexed'])) {
        const { store } = await storeForEntityGroup(group, await driverOf(), side);
        try {
          for (const kase of group.cases) {
            const label = `${host} ${side}: ${kase.name}`;
            const explained = await store.explain(kase.query);
            const strict = () => Promise.resolve().then(() => store.execute(kase.query, { strict: true }));
            if (ENTITY_COUNTS.counts.has(kase.name)) {
              assert.equal(explained.mode, 'native', label);
              assert.match(explained.sql, /^SELECT COUNT\(\*\) AS "value" FROM /, label);
              assert.equal(explained.residual, null, label);
              assert.deepEqual(await strict(), engineOutcome(kase.query, group.documents).value, label);
            }
            else if (ENTITY_COUNTS.native.has(kase.name)) assert.equal(explained.mode, 'native', label);
            else if (ENTITY_COUNTS.row.has(kase.name)) {
              assert.equal(explained.mode, 'row', label);
              assert.equal(explained.residual.mode, 'row', label);
              assert.equal(reasonId(explained.residual.reasons[0].reason), 'entity.projection', label);
              assert.match(explained.sql, /\b(LIMIT|OFFSET)\b/, label);
              assert.equal(explained.streaming, 'row', label);
              await assert.rejects(strict, { code: 'JD0010' }, label);
            }
            else {
              const kept = ENTITY_COUNTS.kept.get(kase.name);
              assert.equal(explained.mode, 'set', label);
              assert.equal(reasonId(explained.residual.reasons[0].reason), kept?.reason, label);
              await assert.rejects(strict, { code: 'JD0010' }, label);
              if (kept?.raises !== undefined) {
                await assert.rejects(Promise.resolve().then(() => store.execute(kase.query)), { code: kept.raises }, label);
              }
            }
            assert.equal(await runEntityCase(store, group.documents, kase, 'native'), null, label);
            assert.equal(await runEntityCase(store, group.documents, kase, 'residual'), null, label);
          }
        }
        finally { await store.close(); }
      }
    });
  });

  it('a window over an operator projection of an entity runs per fetched row, wrapped as a chain emits it', async () => {
    const group = loadRelationGroups().find((entry) => entry.group === '11 entity selects');
    assert.ok(group);
    const document = [{ $subsequence: [{ $for: { it: '$.Post[*]' }, $orderby: { $key: '$it.pid' },
      $return: { id: '$it.pid', t: { $upper: '$it.title' } } }, 0, 3] }];
    await onHosts(async (host, driverOf) => {
      const { store } = await storeForEntityGroup(group, await driverOf(), 'indexed');
      try {
        const explained = await store.explain(document);
        assert.equal(explained.mode, 'row', host);
        assert.equal(reasonId(explained.residual.reasons[0].reason), 'entity.projection', host);
        await assert.rejects(Promise.resolve().then(() => store.execute(document, { strict: true })), { code: 'JD0010' }, host);
        assert.deepEqual(await store.execute(document), await store.execute(document, { pushdown: false }), host);
        assert.deepEqual(await store.execute(document), engineOutcome(document, group.documents).value, host);
      }
      finally { await store.close(); }
    });
  });

  it('a count fetches the count, and a window over an operator projection its rows, however many rows the entity holds', async () => {
    const raw = new DatabaseSync(':memory:');
    let fetched = 0;
    const db = await adaptNodeDatabase({
      exec: (sql) => raw.exec(sql), close: () => raw.close(),
      prepare: (sql) => {
        const statement = raw.prepare(sql);
        const counted = (/** @type {any} */ value) => {
          if (/^\s*SELECT\b/i.test(sql)) fetched += Array.isArray(value) ? value.length : value === undefined ? 0 : 1;
          return value;
        };
        return {
          iterate: (/** @type {any[]} */ ...args) => statement.iterate(...args),
          all: (/** @type {any[]} */ ...args) => counted(statement.all(...args)),
          get: (/** @type {any[]} */ ...args) => counted(statement.get(...args)),
          run: (/** @type {any[]} */ ...args) => statement.run(...args),
        };
      },
    });
    const store = await openStore({ $model: '0.1', entities: { Word: { schema: { type: 'object', required: ['id'],
      properties: { id: { type: 'integer', 'x-entity': { key: true } }, text: { type: 'string' } } } } } },
    { driver: { ...nodeDriver(), open: async () => db } });
    try {
      for (let id = 1; id <= 120; id++) await store.entity('Word').create({ id, text: `w${id}` });
      const document = { $count: { $for: { w: '$.Word[*]' }, $return: { id: '$w.id', t: { $upper: '$w.text' } } } };
      fetched = 0;
      assert.equal(await store.execute(document), 120);
      assert.equal(fetched, 1);
      fetched = 0;
      assert.equal(await store.execute(document, { pushdown: false }), 120);
      assert.ok(fetched >= 120, `the engine reads every row: ${fetched}`);
      const window = { $subsequence: [{ $for: { w: '$.Word[*]' }, $orderby: ['$w.id'],
        $return: { id: '$w.id', t: { $upper: '$w.text' } } }, 5, 3] };
      fetched = 0;
      assert.deepEqual(await store.execute(window), [{ id: 6, t: 'W6' }, { id: 7, t: 'W7' }, { id: 8, t: 'W8' }]);
      assert.equal(fetched, 3, 'the statement fetches the window alone');
    }
    finally { await store.close(); }
  });
});

describe('entities: an operator projection runs per fetched row', () => {
  const P = '$.Person[*]';
  const upper = { id: '$p.id', n: { $upper: '$p.name' } };
  const owned = { $eq: ['$q.ownerId', '$p.id'] };
  const pets = { $count: { $for: { q: '$.Pet[*]' }, $where: owned, $return: '$q' } };
  // the one owner a pet's key reaches, read where the owner is past fifty: a pet of a younger owner reaches none
  const elder = (member) => ({ $for: { p: P }, $where: { $and: [owned, { $gt: ['$p.age', 50] }] }, $return: member });
  /** The row documents whose statement fetches a tuple: every binding's row by position, then each hop's value */
  const TUPLES = new Set(['a constructor over a join', 'an operator alone over a join', 'a window over an ordered join',
    'a constructor over a self-join', 'a constructor beside a hop count', 'a constructor beside the members a keyed hop reaches',
    'a window over a join beside a hop', 'a window over a flattened join', 'a constructor over a flattened source beside a hop count',
    'a constructor over a counted group join', 'a window over a counted group join of a flattened source']);
  /** @type {[string, any, 'row' | 'set'][]} the document, and the mode it plans to */
  const CASES = [
    ['an operator alone', { $for: { p: P }, $orderby: ['$p.id'], $return: { $upper: '$p.name' } }, 'row'],
    // an operator alone may yield no item for a row, so a window over its rows is not one over its items
    ['a window over an operator alone', { $subsequence: [{ $for: { p: P }, $orderby: ['$p.id'],
      $return: { $upper: '$p.name' } }, 0, 2] }, 'set'],
    ['a window over a reversed constructor', { $subsequence: [{ $reverse: { $for: { p: P }, $orderby: ['$p.id'],
      $return: upper } }, 1, 2] }, 'row'],
    ['an array constructor under a filter', { $for: { p: P }, $where: { $gt: ['$p.age', 1] }, $orderby: ['$p.id'],
      $return: ['$p.id', { $default: ['$p.nick', 'none'] }, { $exists: '$p.bio' }, { $count: '$p.tup' }] }, 'row'],
    ['a constructor over a member that may be absent or null', { $for: { p: P }, $orderby: ['$p.id'],
      $return: { id: '$p.id', v: { $concat: ['$p.nick', ':', '$p.age'] }, w: { $add: ['$p.age', 1] } } }, 'row'],
    // a join fetches every binding's row beside the others, in the engine's nested-loop order
    ['a constructor over a join', { $for: { p: P, q: '$.Pet[*]' }, $where: owned,
      $return: { n: { $upper: '$p.name' }, k: '$q.kind' } }, 'row'],
    ['an operator alone over a join', { $for: { q: '$.Pet[*]', p: P }, $where: owned,
      $return: { $default: ['$q.weight', '$p.age'] } }, 'row'],
    ['a window over an operator alone over a join', { $subsequence: [{ $for: { q: '$.Pet[*]', p: P }, $where: owned,
      $return: { $default: ['$q.weight', '$p.age'] } }, 1, 2] }, 'set'],
    ['a window over an ordered join', { $subsequence: [{ $for: { p: P, q: '$.Pet[*]' }, $where: owned,
      $orderby: [{ $key: '$q.pid', $dir: 'desc' }], $return: [{ $upper: '$q.kind' }, '$p.id', { $exists: '$q.weight' }] }, 1, 2] },
    'row'],
    // a self-join: every column name is the other binding's too
    ['a constructor over a self-join', { $for: { p: P, o: P }, $where: { $eq: ['$p.id', '$o.id'] },
      $return: { a: { $upper: '$p.name' }, b: '$o.age', c: { $concat: ['$o.nick', '/', '$p.id'] } } }, 'row'],
    // a hop's count, or the member of the one row a keyed hop reaches, is fetched beside the row
    ['a constructor beside a hop count', { $for: { p: P }, $orderby: ['$p.id'], $return: { ...upper, c: pets } }, 'row'],
    ['a constructor beside the members a keyed hop reaches', { $for: { q: '$.Pet[*]' }, $return: [
      { $lower: '$q.kind' }, elder('$p.name'), elder('$p.nick'), elder('$p.bio'), elder('$p.tup'), { o: elder('$p.age') }] }, 'row'],
    ['a window over a join beside a hop', { $subsequence: [{ $for: { p: P, q: '$.Pet[*]' }, $where: owned,
      $return: { k: { $upper: '$q.kind' }, c: pets, n: elder('$p.name') } }, 1] }, 'row'],
    // a hop that may reach several rows is no value a statement row holds
    ['a constructor beside a hop that may reach several rows', { $for: { p: P }, $return: { ...upper,
      k: { $for: { q: '$.Pet[*]' }, $where: { $and: [owned, { $eq: ['$q.kind', 'cat'] }] }, $return: '$q.pid' } } }, 'set'],
    // a nested source the planner flattens: the return reads its variable, bound to the shape the source returns
    ['a constructor over a flattened source', { $for: { p: { $for: { x: P }, $return: '$x' } },
      $return: { n: { $upper: '$p.name' } } }, 'row'],
    ['an operator alone over a flattened source', { $for: { s: [{ $for: { p: P }, $return: { o: { nm: '$p.nick' } } }] },
      $return: { $default: ['$s.o.nm', 'none'] } }, 'row'],
    ['a constructor over a flattened shape, its members absent, null and constant', { $for: {
      s: { $for: { p: P }, $where: { $gt: ['$p.age', 1] }, $return: { k: '$p.id', v: 7, o: { nick: '$p.nick', bio: '$p.bio' } } } },
      $orderby: ['$s.k'], $return: { all: '$s', n: { $default: ['$s.o.nick', 'none'] }, b: { $exists: '$s.o.bio' }, w: { $add: ['$s.v', 1] } } },
    'row'],
    // each level its own variable, named alike or after what it reads
    ['a constructor over two flattened sources of one name', { $for: { p: { $for: { p: { $for: { p: P },
      $return: { a: '$p.name', i: '$p.id' } } }, $return: { b: '$p.a', j: '$p.i' } } }, $orderby: ['$p.j'],
      $return: { c: { $upper: '$p.b' }, j: '$p.j', b: '$p.b' } }, 'row'],
    ['a window over a flattened join', { $subsequence: [{ $for: { s: { $for: { p: P, q: '$.Pet[*]' }, $where: owned,
      $return: { p: '$q.kind', q: '$p.name' } } }, $return: { k: { $upper: '$s.p' }, n: { $concat: ['$s.q', '!'] } } }, 1, 2] }, 'row'],
    ['a constructor over a flattened source beside a hop count', { $for: { s: { $for: { p: P }, $return: { k: '$p.id', n: '$p.name' } } },
      $orderby: ['$s.k'], $return: { n: { $upper: '$s.n' }, c: { $count: { $for: { q: '$.Pet[*]' },
        $where: { $eq: ['$q.ownerId', '$s.k'] }, $return: '$q' } } } }, 'row'],
    // a counted group join the planner inlines: the return reads the count the statement fetches
    ['a constructor over a counted group join', { $for: { p: P },
      $let: { g: [{ $for: { q: '$.Pet[*]' }, $where: owned, $return: '$q' }] }, $orderby: ['$p.id'],
      $return: { ...upper, c: { $count: '$g[*]' } } }, 'row'],
    ['a window over a counted group join of a flattened source', { $subsequence: [{
      $for: { s: { $for: { p: P }, $return: { k: '$p.id', n: '$p.name' } } },
      $let: { g: [{ $for: { q: '$.Pet[*]' }, $where: { $eq: ['$q.ownerId', '$s.k'] }, $return: '$q' }] },
      $where: { $gt: [{ $count: '$g[*]' }, 0] }, $orderby: [{ $key: '$s.k', $dir: 'desc' }],
      $return: [{ $count: '$g[*]' }, { $upper: '$s.n' }, { again: { $count: '$g[*]' } }] }, 0, 2] }, 'row'],
    // a group join read otherwise than by its count is the engine's
    ['a constructor over a group join it reads', { $for: { p: P },
      $let: { g: [{ $for: { q: '$.Pet[*]' }, $where: owned, $return: '$q' }] }, $orderby: ['$p.id'],
      $return: { ...upper, g: ['$g[*].kind'] } }, 'set'],
  ];

  it('one binding or a join streams the return over its rows, a hop\'s value fetched beside them, a FLWOR the planner rewrites included', async () => {
    const group = loadRelationGroups().find((entry) => entry.group === 'entity counts over constructors');
    assert.ok(group);
    await onHosts(async (host, driverOf) => {
      const { store } = await storeForEntityGroup(group, await driverOf(), 'indexed');
      try {
        for (const [name, document, mode] of CASES) {
          const label = `${host}: ${name}`;
          const explained = await store.explain(document);
          assert.equal(explained.mode, mode, label);
          assert.equal(reasonId(explained.residual.reasons[0].reason), name === 'a constructor over a group join it reads' ? 'kind.let' : 'entity.projection', label);
          assert.equal(explained.streaming, mode === 'row' ? 'row' : 'buffered', label);
          assert.equal(explained.sql === null, mode === 'set', label);
          // one binding and no hop is the binding's own selection, its columns under their own names
          if (mode === 'row') assert.equal(explained.sql.includes('"r0_0"'), TUPLES.has(name), label);
          assert.equal(explained.order === null, mode === 'set', label);
          assert.equal(typeof explained.scanNarrative, mode === 'set' ? 'undefined' : 'string', label);
          const kase = { name, query: document };
          assert.equal(await runEntityCase(store, group.documents, kase, 'native'), null, label);
          assert.equal(await runEntityCase(store, group.documents, kase, 'residual'), null, label);
          const items = [];
          for await (const item of store.entity('Person').cursor(document)) items.push(item);
          const answer = engineOutcome(document, group.documents).value;
          assert.deepEqual(items, answer === undefined ? [] : Array.isArray(answer) ? answer : [answer], label);
        }
      }
      finally { await store.close(); }
    });
  });

  it('an external the statement cannot bind sends the call to the engine, named, bare or wrapped as a chain emits it', async () => {
    const group = loadRelationGroups().find((entry) => entry.group === 'entity counts over constructors');
    assert.ok(group);
    const { store } = await storeForEntityGroup(group, nodeDriver(), 'indexed');
    const bare = { $for: { p: P }, $where: { $eq: ['$p.age', '$flag'] }, $orderby: ['$p.id'], $return: upper };
    try {
      for (const document of [bare, [bare]]) {
        const label = JSON.stringify(document).slice(0, 1) === '[' ? 'wrapped' : 'bare';
        assert.equal((await store.explain(document, { externals: { flag: 36 } })).mode, 'row', label);
        assert.deepEqual(await store.execute(document, { externals: { flag: 36 } }),
          engineOutcome(document, group.documents, { flag: 36 }).value, label);
        const externals = { flag: true };
        const explained = await store.explain(document, { externals });
        assert.equal(explained.mode, 'set', label);
        assert.equal(explained.barrier?.construct, 'external', label);
        assert.equal(explained.sql, null, label);
        const answer = await store.execute(document, { externals, pushdown: false });
        assert.deepEqual(await store.execute(document, { externals }), answer, label);
        const items = [];
        for await (const item of store.entity('Person').cursor(document, { externals })) items.push(item);
        assert.deepEqual(items, Array.isArray(document) ? [answer] : answer === undefined ? [] : [answer].flat(), label);
      }
    }
    finally { await store.close(); }
  });

  it('a profile that refuses a full scan reads the statement\'s own plan, as it does for a native one', async () => {
    const group = loadRelationGroups().find((entry) => entry.group === 'entity counts over constructors');
    assert.ok(group);
    const { store } = await storeForEntityGroup(group, nodeDriver(), 'indexed');
    const profile = { refuseFullScan: true, maxRows: 100 };
    try {
      const keyed = { $for: { p: P }, $where: { $eq: ['$p.id', 'p1'] }, $return: upper };
      assert.equal((await store.explain(keyed, { profile })).mode, 'row');
      assert.deepEqual(await store.execute(keyed, { profile }), engineOutcome(keyed, group.documents).value);
      const scanned = { $for: { p: P }, $return: upper };
      assert.equal((await store.explain(scanned, { profile })).mode, 'row');
      await assert.rejects(Promise.resolve().then(() => store.execute(scanned, { profile })), { code: 'JD0011' });
    }
    finally { await store.close(); }
  });

  it('a profile\'s predicate narrows every read of its entity a tuple makes, a hop\'s and a later binding\'s included', async () => {
    const group = loadRelationGroups().find((entry) => entry.group === 'entity counts over constructors');
    assert.ok(group);
    // no dog, and no owner past sixty: the hop counts one pet of p1, and reaches no elder at all
    const profile = { predicates: { Pet: { $ne: ['$it.kind', 'dog'] }, Person: { $lt: ['$it.age', 60] } } };
    const DOCUMENTS = [
      ['a hop count beside an operator', { $for: { p: P }, $orderby: ['$p.id'], $return: { ...upper, c: pets } }],
      ['a join beside a hop', { $for: { q: '$.Pet[*]', p: P }, $where: owned,
        $return: { k: { $upper: '$q.kind' }, c: pets, n: elder('$p.name') } }],
    ];
    await onHosts(async (host, driverOf) => {
      const { store } = await storeForEntityGroup(group, await driverOf(), 'indexed');
      try {
        for (const [name, document] of DOCUMENTS) {
          const label = `${host}: ${name}`;
          assert.equal((await store.explain(document, { profile })).mode, 'row', label);
          const answer = await store.execute(document, { profile });
          assert.deepEqual(answer, await store.execute(document, { profile, pushdown: false }), label);
          assert.notDeepEqual(answer, await store.execute(document), `${label}: the profile narrows the answer`);
          const items = [];
          for await (const item of store.entity('Person').cursor(document, { profile })) items.push(item);
          assert.deepEqual(items, answer === undefined ? [] : Array.isArray(answer) ? answer : [answer], label);
        }
      }
      finally { await store.close(); }
    });
  });

  it('a join through a join-table root fetches the link row beside the rows it links', async () => {
    const group = loadRelationGroups().find((entry) => entry.group === '36 entity group joins through a join table');
    assert.ok(group);
    const document = { $for: { p: P, m: '$.Person_Tag[*]', t: '$.Tag[*]' },
      $where: { $and: [{ $eq: ['$m.Person_key', '$p.id'] }, { $eq: ['$m.Tag_key', '$t.name'] }] },
      $return: { p: { $upper: '$p.name' }, k: '$m.Tag_key', w: { $default: ['$t.weight', 0] } } };
    await onHosts(async (host, driverOf) => {
      const { store } = await storeForEntityGroup(group, await driverOf(), 'indexed');
      try {
        assert.equal((await store.explain(document)).mode, 'row', host);
        const answer = await store.execute(document);
        assert.ok(Array.isArray(answer) && answer.length > 1, host);
        assert.deepEqual(answer, await store.execute(document, { pushdown: false }), host);
        const items = [];
        for await (const item of store.entity('Person').cursor(document)) items.push(item);
        assert.deepEqual(items, answer, host);
      }
      finally { await store.close(); }
    });
  });
});

describe('entities: a string operator takes the members the database and the engine both hold as strings', () => {
  const WORDS_DDL = (/** @type {string} */ prefix) => `CREATE TABLE ${prefix}words (wid integer PRIMARY KEY, plain text NOT NULL, `
    + 'gap text, hole text, maybe text, tally integer NOT NULL, day text NOT NULL);\n'
    + `INSERT INTO ${prefix}words VALUES (1, 'a', 'g', 'h', 'm', 5, '2024-01-01T00:00:00Z');\n`
    + `INSERT INTO ${prefix}words VALUES (2, 'b', NULL, NULL, NULL, 6, '2024-01-02T00:00:00Z');\n`
    + `INSERT INTO ${prefix}words VALUES (3, 'c', 'x', 'y', 'z', 7, '2024-01-03T00:00:00Z');`;
  const column = (/** @type {string} */ name, /** @type {string} */ codec, /** @type {string} */ policy) => ({ name, codec, null: policy });
  const wordsModel = (/** @type {string | null} */ schema) => ({ $model: '0.1', entities: { Word: {
    schema: { type: 'object', required: ['wid'], properties: {
      wid: { type: 'integer', 'x-entity': { key: true } },
      plain: { type: 'string' }, gap: { type: 'string' }, hole: { type: 'string' },
      maybe: { type: ['string', 'null'] }, tally: { type: 'integer' }, day: { type: 'string', format: 'date-time' } } },
    physical: { ...(schema === null ? {} : { schema }), table: 'words', columns: {
      wid: column('wid', 'integer', 'reject'), plain: column('plain', 'text', 'reject'),
      gap: column('gap', 'text', 'absent'), hole: column('hole', 'text', 'null'), maybe: column('maybe', 'text', 'null'),
      tally: column('tally', 'integer', 'reject'), day: column('day', 'datetime', 'reject') } },
  } } });
  const over = (/** @type {string} */ member, /** @type {string} */ operator = '$upper') =>
    ({ $count: { $for: { w: '$.Word[*]' }, $return: { w: '$w.wid', v: { [operator]: `$w.${member}` } } } });

  /** member → whether the count is native, and the code the engine raises over the table's rows */
  const MEMBERS = /** @type {[string, boolean, string | undefined][]} */ ([
    ['plain', true, undefined], // text, NOT NULL
    ['gap', true, undefined], // text, a NULL is a member that is not there
    ['hole', false, 'JQ2001'], // text, a NULL is a present `null` the schema does not mention
    ['maybe', false, 'JQ2001'], // text, a NULL is a present `null` the schema mentions
    ['tally', false, 'JQ2001'], // an integer column, which the engine's string operators refuse
    ['day', false, undefined], // a text column read through the datetime codec
  ]);

  it('only a column that stores text and reads no NULL as a null is a string for the planner', async () => {
    await onBothEnginesPhysical(wordsModel, WORDS_DDL, async (store, host) => {
      for (const [member, native, raises] of MEMBERS) {
        for (const operator of ['$upper', '$lower', '$string-length']) {
          const label = `${host}: ${operator} of ${member}`;
          const document = over(member, operator);
          const explained = await store.explain(document);
          assert.equal(explained.mode, native ? 'native' : 'set', label);
          if (!native) assert.equal(reasonId(explained.residual.reasons[0].reason), 'entity.projection', label);
          const run = await outcome(() => store.execute(document));
          const engine = await outcome(() => store.execute(document, { pushdown: false }));
          assert.deepEqual(run, engine, label);
          assert.equal(run.code, raises, label);
          if (raises === undefined) assert.equal(run.value, 3, label);
        }
      }
    });
  });

  it('a return run per fetched row reads each column as the engine reads the decoded row', async () => {
    // a NULL that is no member, a NULL that is a present `null`
    const document = { $subsequence: [{ $for: { w: '$.Word[*]' }, $orderby: ['$w.wid'], $return: {
      w: '$w.wid', g: { $default: ['$w.gap', 'none'] }, h: { $default: ['$w.hole', 'none'] },
      m: { $exists: '$w.maybe' }, j: { $concat: ['$w.maybe', '-', '$w.gap', '-', '$w.plain'] },
      t: { $add: ['$w.tally', 0.5] } } }, 1] };
    // a value read through a codec, which PostgreSQL keeps out of every native statement
    const dated = { $for: { w: '$.Word[*]' }, $return: [{ $default: ['$w.day', 'never'] }, { $exists: '$w.day' }] };
    await onBothEnginesPhysical(wordsModel, WORDS_DDL, async (store, host) => {
      assert.equal((await store.explain(document)).mode, 'row', host);
      const answer = await store.execute(document);
      assert.deepEqual(answer, await store.execute(document, { pushdown: false }), host);
      assert.equal(answer.length, 2, host);
      assert.equal(answer[0].g, 'none', host);
      assert.equal(answer[0].h, null, host);
      const items = [];
      for await (const item of store.entity('Word').cursor(document)) items.push(item);
      assert.deepEqual(items, answer, host);
      assert.equal((await store.explain(dated)).mode, host === 'postgres' ? 'set' : 'row', host);
      assert.deepEqual(await store.execute(dated), await store.execute(dated, { pushdown: false }), host);
    });
  });

  it('a keyed hop into an adopted table reads a NULL as its column\'s policy reads it, beside an operator', async () => {
    const own = (/** @type {string} */ member) => ({ $for: { b: '$.Word[*]' }, $where: { $eq: ['$b.wid', '$a.wid'] }, $return: member });
    const document = { $for: { a: '$.Word[*]' }, $orderby: ['$a.wid'],
      $return: { w: '$a.wid', u: { $upper: '$a.plain' }, h: own('$b.hole'), g: own('$b.gap') } };
    await onBothEnginesPhysical(wordsModel, WORDS_DDL, async (store, host) => {
      assert.equal((await store.explain(document)).mode, 'row', host);
      const answer = await store.execute(document);
      assert.deepEqual(answer, await store.execute(document, { pushdown: false }), host);
      // a NULL that is a present `null`, and a NULL that is no member
      assert.deepEqual(answer[1], { w: 2, u: 'B', h: null }, host);
      const items = [];
      for await (const item of store.entity('Word').cursor(document)) items.push(item);
      assert.deepEqual(items, answer, host);
    });
  });

  it('an adopted table joined to itself reads each binding\'s columns as the engine reads its decoded row', async () => {
    const document = { $for: { a: '$.Word[*]', b: '$.Word[*]' }, $where: { $eq: ['$a.wid', '$b.wid'] },
      $orderby: [{ $key: '$a.wid', $dir: 'desc' }], $return: { a: '$a.wid', g: { $default: ['$b.gap', 'none'] },
        h: { $default: ['$a.hole', 'none'] }, j: { $concat: ['$a.maybe', '-', '$b.gap', '-', '$b.plain'] },
        t: { $add: ['$b.tally', 0.5] } } };
    await onBothEnginesPhysical(wordsModel, WORDS_DDL, async (store, host) => {
      assert.equal((await store.explain(document)).mode, 'row', host);
      const answer = await store.execute(document);
      assert.deepEqual(answer, await store.execute(document, { pushdown: false }), host);
      assert.equal(answer.length, 3, host);
      assert.deepEqual(answer[1], { a: 2, g: 'none', h: null, j: 'null--b', t: 6.5 }, host);
      const items = [];
      for await (const item of store.entity('Word').cursor(document)) items.push(item);
      assert.deepEqual(items, answer, host);
    });
  });

  it('concatenation takes a column of any scalar codec, arithmetic a numeric column alone', async () => {
    /** member → [concatenation native, its code; arithmetic native, its code] on SQLite */
    const EXPECTED = /** @type {Record<string, [boolean, string | undefined, boolean, string | undefined]>} */ ({
      plain: [true, undefined, false, 'JQ2001'],
      gap: [true, undefined, false, 'JQ2001'], // a NULL is no member: an empty operand concatenates as ''
      hole: [true, undefined, false, 'JQ2001'], // a NULL is a present `null`, which concatenates as 'null'
      maybe: [true, undefined, false, 'JQ2001'],
      tally: [true, undefined, true, undefined], // an integer column
      day: [false, undefined, false, 'JQ2001'], // a codec past the scalar ones proves nothing
    });
    await onBothEnginesPhysical(wordsModel, WORDS_DDL, async (store, host) => {
      // a column that reads a NULL as a present `null` is native on both engines
      /** @type {string[]} */
      const unaddressable = [];
      for (const [member, [joined, joinRaises, summed, sumRaises]] of Object.entries(EXPECTED)) {
        for (const [operator, native, raises] of /** @type {[string, boolean, string | undefined][]} */ ([
          ['$concat', joined, joinRaises], ['$add', summed, sumRaises]])) {
          const label = `${host}: ${operator} of ${member}`;
          const document = { $count: { $for: { w: '$.Word[*]' }, $return: { w: '$w.wid',
            v: operator === '$concat' ? { $concat: [`$w.${member}`, '-'] } : { $add: [`$w.${member}`, 1] } } } };
          const explained = await store.explain(document);
          assert.equal(explained.mode, native && !unaddressable.includes(member) ? 'native' : 'set', label);
          const run = await outcome(() => store.execute(document));
          assert.deepEqual(run, await outcome(() => store.execute(document, { pushdown: false })), label);
          assert.equal(run.code, raises, label);
          if (raises === undefined) assert.equal(run.value, 3, label);
        }
      }
    });
  });

  it('a presence test and a default take every member, whatever the column holds', async () => {
    await onBothEnginesPhysical(wordsModel, WORDS_DDL, async (store, host) => {
      for (const [member] of MEMBERS) {
        for (const document of [
          { $count: { $for: { w: '$.Word[*]' }, $return: { v: { $exists: `$w.${member}` }, c: { $count: `$w.${member}` } } } },
          { $count: { $for: { w: '$.Word[*]' }, $return: { v: { $default: [`$w.${member}`, 'none'] } } } },
        ]) {
          const label = `${host}: ${member}`;
          const run = await outcome(() => store.execute(document));
          assert.deepEqual(run, await outcome(() => store.execute(document, { pushdown: false })), label);
          assert.equal(run.value, 3, label);
        }
      }
      // a column is counted without being read, whatever it holds; PostgreSQL keeps a date read through a
      // codec out of every native statement, so its path is no member path there
      const unaddressable = host === 'postgres' ? ['day'] : [];
      for (const [member] of MEMBERS) {
        const explained = await store.explain({ $count: { $for: { w: '$.Word[*]' }, $return: { v: { $exists: `$w.${member}` } } } });
        assert.equal(explained.mode, unaddressable.includes(member) ? 'set' : 'native', `${host}: $exists of ${member}`);
      }
    });
  });

  it('an epoch column keeps a number beside the string and proves nothing: the count stays in the engine', async () => {
    const model = { $model: '0.1', entities: { Event: { schema: { type: 'object', required: ['eid'], properties: {
      eid: { type: 'integer', 'x-entity': { key: true } }, label: { type: 'string' },
      at: { type: 'string', format: 'date-time', 'x-entity': { column: 'integer' } } } } } } };
    await onBothEngines(model, async (store, host) => {
      await store.entity('Event').create({ eid: 1, label: 'a', at: '2024-01-01T00:00:00Z' });
      await store.entity('Event').create({ eid: 2, label: 'b' });
      const counted = (/** @type {string} */ member) => ({ $count: { $for: { e: '$.Event[*]' }, $return: { v: { $upper: `$e.${member}` } } } });
      assert.equal((await store.explain(counted('label'))).mode, 'native', host);
      assert.equal((await store.explain(counted('at'))).mode, 'set', host);
      for (const member of ['label', 'at']) {
        assert.deepEqual(await outcome(() => store.execute(counted(member))), { value: 2 }, `${host}: ${member}`);
      }
    });
  });
});

describe('a conjunct over an operator that cannot raise lets a later conjunct narrow the rows', () => {
  const model = { $model: '0.1', collections: { rows: { key: null, identity: 'integer', indexes: [{ name: 'by_id', path: '$.id' }],
    schema: { type: 'object', properties: { id: { type: 'string' }, s: { type: 'string' }, n: { type: 'integer' }, z: {} } } } } };
  const documents = [{ id: 'a', s: 'ada', n: 1, z: 1 }, { id: 'b', s: 'kid', n: 2, z: [1] }, { id: 'c', n: 3, z: 'x' }];
  const where = (/** @type {any} */ first) => ({ $for: { it: '$[*]' }, $where: { $and: [first, { $eq: ['$it.id', 'a'] }] }, $return: '$it.id' });
  /** Whether the later equality waits behind the first conjunct: in the engine, or as a registered function of its own. */
  const behind = (/** @type {any} */ explained) => explained.sql.includes('/$where/$and/1')
    || (explained.residual?.reasons ?? []).some((/** @type {any} */ entry) => reasonId(entry.reason) === 'predicate.afterRaising');

  it('a concatenation or a sum of typed members is total: the later equality is in the statement', async () => {
    await onBothEngines(model, async (store, host) => {
      const rows = store.collection('rows');
      for (const document of documents) await rows.insert(document);
      for (const first of [{ $eq: [{ $concat: ['$it.s', '!'] }, 'ada!'] }, { $ne: [{ $add: ['$it.n', 0.5] }, 9] }]) {
        const query = where(first);
        const label = `${host}: ${JSON.stringify(first)}`;
        const explained = await rows.explain(query);
        assert.equal(behind(explained), false, label);
        // an index on PostgreSQL keys a string's leading characters, which this short one is all of
        assert.match(explained.sql, /(?:"gx_id"|left\("gx_id", 128\)) = /, label);
        assert.deepEqual(await outcome(() => rows.execute(query)), engineOutcome(query, documents), label);
        assert.deepEqual(await outcome(() => rows.execute(query)), { value: 'a' }, label);
      }
    });
  });

  it('a concatenation of an untyped member can raise: the later equality stays behind it and the engine raises', async () => {
    await onBothEngines(model, async (store, host) => {
      const rows = store.collection('rows');
      for (const document of documents) await rows.insert(document);
      const query = where({ $eq: [{ $concat: ['$it.z'] }, '1'] });
      assert.equal(behind(await rows.explain(query)), true, host);
      assert.deepEqual(await outcome(() => rows.execute(query)), { code: 'JQ2001' }, host);
      assert.deepEqual(engineOutcome(query, documents), { code: 'JQ2001' }, host);
    });
  });
});
