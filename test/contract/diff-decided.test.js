//@ts-check
/**
 * @file `diffContracts` where a conditional, a `contains` or a union
 * changed in a way the walk now decides: an `if` beside two branches
 * unlike each other, a `contains` between two counts, a union variant
 * that overlaps others changed in place. Each case pins the classified
 * changes exactly; a differential over generated pairs then validates
 * every sample against both sides with each compiled contract's own
 * validator and checks that no value moves where the class says none
 * does — a value lost without a breaking (or unknown) change, or gained
 * without an additive one.
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';

import { compileContract } from '@jarenjs/contract';
import { diffContracts } from '@jarenjs/contract/diff';

/** @param {any} op */
const one = (op) => ({ $contract: '0.1', operations: { 'a.b': op } });
/** An operation taking `x` as a body member, or returning it. @param {'input' | 'output'} where @param {any} x */
const take = (where, x) => one(where === 'input'
  ? { kind: 'command', input: { type: 'object', properties: { x } }, output: true, http: { method: 'POST', path: '/a' } }
  : { kind: 'read', output: x, http: { method: 'GET', path: '/a' } });
const root = { input: '/operations/a.b/input/properties/x', output: '/operations/a.b/output' };
/** Each change as [class, rule, kind, pointer below `x`]. @param {any} d @param {'input' | 'output'} where */
const flat = (d, where) => ['breaking', 'additive', 'neutral', 'unknown'].flatMap((name) =>
  d[name].map((/** @type {any} */ c) => [name, c.rule, c.kind, c.docPath.slice(root[where].length)]));
/** @param {any} p @param {any} q @param {'input' | 'output'} [where] */
const classed = (p, q, where = 'input') => flat(diffContracts(take(where, p), take(where, q)), where);

describe('diffContracts — an if beside a then and an else unlike each other (was R15)', () => {
  it('moves nothing where every value it moves is one both branches accept', () => {
    assert.deepStrictEqual(classed({ if: { type: 'string' }, then: { maxLength: 3 }, else: { minimum: 0 } },
      { if: { type: ['string', 'boolean'] }, then: { maxLength: 3 }, else: { minimum: 0 } }), []);
    // a nullable respelling inside it is reported as one, and nothing else
    assert.deepStrictEqual(classed({ if: { type: ['boolean', 'null'] }, then: { maxLength: 3 }, else: { minimum: 0 } },
      { if: { anyOf: [{ type: 'boolean' }, { type: 'null' }] }, then: { maxLength: 3 }, else: { minimum: 0 } }), [['neutral', 'R16', 'schema-respelled', '/if']]);
  });

  it('reads the if by direction where one branch lies within the other', () => {
    // a then within the else: what passes the if must pass the then too, so an if that admits less widens the node
    const within = { then: { type: 'object', required: ['j'] }, else: { type: 'object' } };
    assert.deepStrictEqual(classed({ if: { required: ['k'] }, ...within }, { if: { required: ['k', 'n'] }, ...within }),
      [['additive', 'R7', 'input-widened', '/if/required']]);
    assert.deepStrictEqual(classed({ if: { required: ['k', 'n'] }, ...within }, { if: { required: ['k'] }, ...within }),
      [['breaking', 'R6', 'input-narrowed', '/if/required']]);
    // an else within the then: what fails the if must pass the else too, so an if that admits less narrows the node
    const wider = { then: { type: 'object' }, else: { type: 'object', required: ['j'] } };
    assert.deepStrictEqual(classed({ if: { required: ['k'] }, ...wider }, { if: { required: ['k', 'n'] }, ...wider }),
      [['breaking', 'R6', 'input-narrowed', '/if/required']]);
    // an else of true is a branch like any other
    assert.deepStrictEqual(classed({ if: { required: ['k'] }, then: { required: ['j'] }, else: true }, { if: { required: ['k', 'n'] }, then: { required: ['j'] }, else: true }),
      [['additive', 'R7', 'input-widened', '/if/required']]);
    // under an output the reading is the consumer's
    assert.deepStrictEqual(classed({ if: { required: ['k'] }, ...within }, { if: { required: ['k', 'n'] }, ...within }, 'output'),
      [['breaking', 'R8', 'output-widened', '/if/required']]);
  });

  it('stays R15 where the branches judge a moved value apart and neither lies within the other', () => {
    for (const [p, q] of [
      [{ if: { required: ['k'] }, then: { required: ['c'] }, else: { required: ['d'] } }, { if: { required: ['k', 'n'] }, then: { required: ['c'] }, else: { required: ['d'] } }],
      [{ if: { type: 'string' }, then: { maxLength: 3 }, else: { minimum: 0 } }, { if: { type: ['string', 'number'] }, then: { maxLength: 3 }, else: { minimum: 0 } }],
      [{ if: { minLength: 2 }, then: { maxLength: 3, type: 'string' }, else: { type: 'string', pattern: '^a' } }, { if: { minLength: 1 }, then: { maxLength: 3, type: 'string' }, else: { type: 'string', pattern: '^a' } }],
    ]) assert.deepStrictEqual(classed(p, q), [['unknown', 'R15', 'schema-unknown', '/if']], JSON.stringify(q));
  });
});

describe('diffContracts — a contains between two counts (was R15)', () => {
  it('a change to what matches moves arrays both ways', () => {
    const counted = { type: 'array', minContains: 1, maxContains: 2 };
    assert.deepStrictEqual(classed({ ...counted, contains: { type: 'string' } }, { ...counted, contains: { type: ['string', 'number'] } }),
      [['breaking', 'R6', 'input-narrowed', '/contains/type'], ['additive', 'R7', 'input-widened', '/contains/type']]);
    assert.deepStrictEqual(classed({ ...counted, contains: { type: 'string' } }, { ...counted, contains: { type: ['string', 'number'] } }, 'output'),
      [['breaking', 'R8', 'output-widened', '/contains/type'], ['additive', 'R9', 'output-narrowed', '/contains/type']]);
    // a member a matching item must now carry: fewer items match
    assert.deepStrictEqual(classed({ ...counted, contains: { type: 'object', required: ['k'] } }, { ...counted, contains: { type: 'object', required: ['k', 'n'] } }),
      [['breaking', 'R6', 'input-narrowed', '/contains/required'], ['additive', 'R7', 'input-widened', '/contains/required']]);
  });

  it('stays R15 beside another bound on the arrays, counts that changed, or a contains read as accepting nothing', () => {
    const at = [['unknown', 'R15', 'schema-unknown', '/contains']];
    assert.deepStrictEqual(classed({ type: 'array', maxItems: 3, minContains: 1, maxContains: 2, contains: { type: 'string' } },
      { type: 'array', maxItems: 3, minContains: 1, maxContains: 2, contains: { type: ['string', 'number'] } }), at);
    assert.deepStrictEqual(classed({ type: 'array', minContains: 1, maxContains: 2, contains: { type: 'string', pattern: '(?=(a))(?!\\1)' } },
      { type: 'array', minContains: 1, maxContains: 2, contains: { type: 'string' } }), at);
    assert.deepStrictEqual(flat(diffContracts(take('input', { type: 'array', minContains: 1, maxContains: 2, contains: { type: 'string' } }),
      take('input', { type: 'array', minContains: 1, maxContains: 3, contains: { type: 'number' } })), 'input'), [...at, ['unknown', 'R15', 'schema-unknown', '/maxContains']]);
  });
});

describe('diffContracts — a union variant that overlaps others, changed in place (was R15)', () => {
  it('moves nothing where another variant accepts every value it moves (anyOf)', () => {
    assert.deepStrictEqual(classed({ anyOf: [{ type: 'string' }, { type: 'string', maxLength: 3 }] }, { anyOf: [{ type: 'string' }, { type: 'string', maxLength: 2 }] }), []);
    assert.deepStrictEqual(classed({ anyOf: [{ type: 'object', required: ['k'] }, { type: 'object' }] }, { anyOf: [{ type: 'object', required: ['k', 'n'] }, { type: 'object' }] }), []);
    // a variant without a type: the values of the types its keywords judge
    assert.deepStrictEqual(classed({ anyOf: [{ anyOf: [{ type: 'string', maxLength: 5 }, { minimum: 1 }] }, { type: 'null' }] },
      { anyOf: [{ anyOf: [{ type: 'string', maxLength: 3 }, { minimum: 1 }] }, { type: 'null' }] }), []);
  });

  it('moves as the variant does where no other variant may accept a value it moves', () => {
    assert.deepStrictEqual(classed({ anyOf: [{ type: ['string', 'number'], maximum: 3 }, { type: 'string' }] }, { anyOf: [{ type: ['string', 'number'], maximum: 2 }, { type: 'string' }] }),
      [['breaking', 'R6', 'input-narrowed', '/anyOf/0/maximum']]);
    assert.deepStrictEqual(classed({ anyOf: [{ maxLength: 5 }, { type: 'integer' }] }, { anyOf: [{ maxLength: 3 }, { type: 'integer' }] }),
      [['breaking', 'R6', 'input-narrowed', '/anyOf/0/maxLength']]);
    // a type that moved: the values only it judges move; those another variant accepts do not
    assert.deepStrictEqual(classed({ anyOf: [{ type: 'string' }, { type: 'string', maxLength: 3 }, { type: 'number' }] }, { anyOf: [{ type: 'string' }, { type: 'string', maxLength: 3 }, { type: 'string', minLength: 5 }] }),
      [['breaking', 'R6', 'input-narrowed', '/anyOf/2/type']]);
  });

  it('a oneOf moves the other way where exactly one other variant accepts every value moved, and not at all where two do', () => {
    assert.deepStrictEqual(classed({ oneOf: [{ type: 'string', maxLength: 3 }, { type: 'string' }] }, { oneOf: [{ type: 'string', maxLength: 2 }, { type: 'string' }] }),
      [['additive', 'R7', 'input-widened', '/oneOf/0/maxLength']]);
    assert.deepStrictEqual(classed({ oneOf: [{ type: 'string', maxLength: 3 }, { type: 'string' }, { type: 'string' }] }, { oneOf: [{ type: 'string', maxLength: 2 }, { type: 'string' }, { type: 'string' }] }), []);
    // a nullable respelling of an overlapping variant moves no value
    assert.deepStrictEqual(classed({ anyOf: [{ type: ['string', 'null'] }, { type: 'string' }] }, { anyOf: [{ anyOf: [{ type: 'string' }, { type: 'null' }] }, { type: 'string' }] }),
      [['neutral', 'R16', 'schema-respelled', '/anyOf/0']]);
  });

  it('stays R15 where another variant judges some of the values moved, or integer values meet a number variant', () => {
    const at = (/** @type {string} */ key) => [['unknown', 'R15', 'schema-unknown', `/${key}`]];
    assert.deepStrictEqual(classed({ anyOf: [{ type: 'string', maxLength: 3 }, { type: 'string', pattern: '^a' }] }, { anyOf: [{ type: 'string', maxLength: 2 }, { type: 'string', pattern: '^a' }] }), at('anyOf'));
    assert.deepStrictEqual(classed({ oneOf: [{ type: 'string', maxLength: 3 }, { type: 'string' }, { type: 'string', minLength: 1 }] }, { oneOf: [{ type: 'string', maxLength: 2 }, { type: 'string' }, { type: 'string', minLength: 1 }] }), at('oneOf'));
    assert.deepStrictEqual(classed({ anyOf: [{ type: 'number', maximum: 3 }, { type: 'integer' }] }, { anyOf: [{ type: 'number', maximum: 2 }, { type: 'integer' }] }), at('anyOf'));
  });
});

describe('diffContracts — the decided subsets against the validator', () => {
  const values = [null, true, false, 0, 1, 2, 2.5, 3, 4, -1, '', 'a', 'ab', 'abc', 'abcd', 'b', 'ba', 'abcdef',
    [], [1], ['a'], ['a', 'b'], ['a', 1], ['a', 'a', 'a'], [1, 2, 3], [1, 'a', 2], ['abcd'], ['a', 'a', 1], ['a', 'a', 'a', 1],
    {}, { k: 1 }, { k: 1, n: 1 }, { j: 1 }, { k: 1, j: 1 }, { k: 1, n: 1, j: 1 }, { a: 1 }];
  /** @type {Map<string, any>} */
  const contracts = new Map();
  /** @param {'input' | 'output'} where @param {any} x */
  const compiled = (where, x) => {
    const key = where + JSON.stringify(x);
    if (!contracts.has(key)) contracts.set(key, compileContract(take(where, x)));
    return contracts.get(key);
  };
  /**
   * Each pair's classes against what each side's validator takes: a value
   * the consumer of `p` can no longer take needs a breaking or an unknown
   * change, one it newly can an additive or an unknown change. Returns
   * the pairs that contradict their class, and how many pairs were
   * decided (no unknown change).
   * @param {[any, any][]} pairs
   */
  const contradictions = (pairs) => {
    /** @type {string[]} */
    const found = [];
    let decided = 0;
    for (const where of /** @type {const} */ (['input', 'output'])) {
      for (const [p, q] of pairs) {
        const [A, B] = [compiled(where, p), compiled(where, q)];
        const d = diffContracts(A, B);
        if (d.unknown.length > 0) continue;
        decided++;
        /** @param {any} contract @param {unknown} v */
        const takes = (contract, v) => contract.operations['a.b'][where].validate(where === 'input' ? { x: v } : v).valid;
        for (const v of values) {
          const [x, y] = [takes(A, v), takes(B, v)];
          const lost = where === 'input' ? x && !y : y && !x;
          const gained = where === 'input' ? y && !x : x && !y;
          if ((lost && d.breaking.length === 0) || (gained && d.additive.length === 0)) found.push(`${where} ${JSON.stringify([p, q, v])}`);
        }
      }
    }
    return { found, decided };
  };

  it('an if beside two branches: no value moves against its class', () => {
    const ifs = [{ type: 'string' }, { type: ['string', 'boolean'] }, { minLength: 2 }, { required: ['k'] }, { required: ['k', 'n'] }, { minimum: 2 }];
    const branches = [true, { type: 'string', maxLength: 3 }, { maxLength: 3 }, { minimum: 0 }, { required: ['j'] }, { type: 'object', required: ['j'] }, { not: {} }];
    /** @type {[any, any][]} */
    const pairs = [];
    for (const i of ifs) for (const j of ifs) for (const t of branches) for (const e of branches) {
      if (i !== j && t !== e) pairs.push([{ if: i, then: t, else: e }, { if: j, then: t, else: e }]);
    }
    const { found, decided } = contradictions(pairs);
    assert.deepStrictEqual(found, []);
    assert.deepStrictEqual([pairs.length, decided], [1260, 1112]);
  });

  it('a union variant changed in place and a contains between counts: no value moves against its class', () => {
    const variants = [{ type: 'string' }, { type: 'string', maxLength: 3 }, { type: ['string', 'number'], maximum: 3 }, { maxLength: 5 }, { type: 'integer' },
      { type: 'number', maximum: 3 }, { type: 'object' }, { type: 'object', required: ['k'] }, { minimum: 1 }];
    /** @type {[any, any][]} */
    const pairs = [];
    for (const key of ['anyOf', 'oneOf']) for (const p of variants) for (const q of variants) for (const o of variants) {
      if (p !== q) pairs.push([{ [key]: [p, o] }, { [key]: [q, o] }]);
    }
    const matches = [{ type: 'string' }, { type: ['string', 'number'] }, { type: 'string', maxLength: 3 }, { const: 'a' }, { minimum: 2 }];
    for (const c of matches) for (const e of matches) for (const [min, max] of [[1, 1], [1, 2]]) {
      if (c !== e) pairs.push([{ type: 'array', contains: c, minContains: min, maxContains: max }, { type: 'array', contains: e, minContains: min, maxContains: max }]);
    }
    const { found, decided } = contradictions(pairs);
    assert.deepStrictEqual(found, []);
    assert.deepStrictEqual([pairs.length, decided], [1336, 960]);
  });
});
