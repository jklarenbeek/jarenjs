//@ts-check
/**
 * @file A member of one type compared with a value of the other kind — a
 * literal, an external, a list holding both strings and numbers (an
 * external's items or a `$seq` of literals) — answers alike on SQLite and on
 * PostgreSQL, on a store that validates its writes and on one that validates
 * nothing and so holds a null at the member, a number at a string member, or
 * a string that spells a number at a number, integer or boolean member: that
 * document is found where the engine finds it, and only there. On PostgreSQL
 * such a store holds any string at a number member too (a SQLite table
 * refuses one that spells no number at that member's column). A SQLite
 * column holds a value of the other kind converted to its own type (`7` as
 * `'7'`, `'07'` as `7`), so a comparison of that kind reads the member off
 * the document: a number among the string column's texts of numbers, which
 * its index seeks, a string's equality where the number column equals it too.
 * On PostgreSQL the branch of the other kind stands beside the member's
 * column read NULL, which is what a document of that kind is there, so the
 * member's index seeks both branches and no statement reads every document.
 * A store that validates its writes holds no document of the other kind, so
 * it has no such branch: a literal of that kind equals nothing, and an
 * external's list is tested at the member's kind alone.
 * Every answer equals the residual's.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { JarenValidator } from '@jarenjs/validate';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDriver } from '@jarenjs/db/postgres';

const url = process.env.JAREN_PG_URL;
const MODEL = {
  $model: '0.1',
  collections: {
    c: {
      key: '/id', schema: { type: 'object', properties: {
        id: { type: 'string' }, n: { type: 'number' }, s: { type: 'string' }, i: { type: 'integer' }, b: { type: 'boolean' } } },
      indexes: [{ name: 'by_n', path: '$.n' }, { name: 'by_s', path: '$.s' }, { name: 'by_i', path: '$.i' }, { name: 'by_b', path: '$.b' }],
    },
  },
};
const ROWS = 400;
/** @param {any} where */
const over = (where) => ({ $for: { it: '$[*]' }, $where: where, $orderby: ['$it.id'], $return: '$it.id' });
/** What both stores hold: documents of the member's own type (every tenth string begins with digits, as a number's text does), and one without either member. */
const CONFORMING = [...Array.from({ length: ROWS }, (_, g) => ({ id: `r${g}`, n: g, s: g % 10 === 0 ? `${g}-${g}` : `s${g}`, i: g, b: g % 2 === 0 })),
  { id: 'none' }];
/**
 * What only a store that validates nothing holds: a null at each member, a
 * string that spells a number at the number member, numbers at the string
 * member (`10` orders after `8` and its text before `'8'`), and strings that
 * spell a number otherwise than its digits at the number, integer and boolean
 * members, which their columns hold as that number (past 2^53 at the number
 * member as the double nearest it).
 */
const UNVALIDATED = [{ id: 'nul', n: null, s: null }, { id: 'wq', n: '5' }, { id: 'ws', s: 7 }, { id: 'wt', s: 10 },
  { id: 'wf', s: 7.5 }, { id: 'wd', n: '07' }, { id: 'wi', i: '07', b: '01' }, { id: 'wj', i: '7', b: '1' },
  { id: 'wl', n: '9007199254740993', i: '9007199254740993' }];
/** What a PostgreSQL store that validates nothing holds beside: a string that spells no number at the number member. */
const OTHER_KIND = [{ id: 'wn', n: 's1' }];

/** Each case: a document, its externals, the ids it answers of {@link CONFORMING}, and those of a document of the other kind. */
const CASES = {
  numberMember: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: [5, 's1'] }, ['r5'], ['wn']],
  numberMemberDigits: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: [7, '5'] }, ['r7'], ['wq']],
  numberMemberObject: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: { a: 's1', b: 7 } }, ['r7'], ['wn']],
  stringMember: [over({ $eq: ['$it.s', '$ids[*]'] }), { ids: ['s5', 7] }, ['r5'], ['ws']],
  numberMemberLiterals: [over({ $eq: ['$it.n', { $seq: [5, 's1'] }] }), {}, ['r5'], ['wn']],
  numberDigitsLiterals: [over({ $eq: ['$it.n', { $seq: [7, '5'] }] }), {}, ['r7'], ['wq']],
  stringMemberLiterals: [over({ $eq: ['$it.s', { $seq: ['s5', 7] }] }), {}, ['r5'], ['ws']],
};
/**
 * Each case: a member compared with a value of the other kind, or with its
 * own kind where the store may hold the other there; its externals; and the
 * ids among {@link UNVALIDATED} and {@link OTHER_KIND} it answers where the
 * store holds them.
 */
const ACROSS = {
  numberAtString: [over({ $eq: ['$it.s', 7] }), {}, ['ws']],
  numberFirstAtString: [over({ $eq: [7, '$it.s'] }), {}, ['ws']],
  numberApartAtString: [over({ $ne: ['$it.s', 7] }), {}, ['wf', 'wt']],
  numbersBelowAtString: [over({ $lt: ['$it.s', 8] }), {}, ['wf', 'ws']],
  numbersFromAtString: [over({ $ge: ['$it.s', 7.5] }), {}, ['wf', 'wt']],
  externalNumberAtString: [over({ $eq: ['$it.s', '$x'] }), { x: 7 }, ['ws']],
  externalTextAtString: [over({ $eq: ['$it.s', '$x'] }), { x: 's5' }, []],
  externalBelowAtString: [over({ $lt: ['$it.s', '$x'] }), { x: 8 }, ['wf', 'ws']],
  externalApartAtString: [over({ $ne: ['$it.s', '$x'] }), { x: 7 }, ['wf', 'wt']],
  numbersListAtString: [over({ $eq: ['$it.s', '$ids[*]'] }), { ids: [7, 10] }, ['ws', 'wt']],
  textsListAtString: [over({ $eq: ['$it.s', '$ids[*]'] }), { ids: ['s5', '10-10'] }, []],
  numbersSeqAtString: [over({ $eq: ['$it.s', { $seq: [7.5, 10] }] }), {}, ['wf', 'wt']],
  textAtNumber: [over({ $eq: ['$it.n', '7'] }), {}, []],
  sameTextAtNumber: [over({ $eq: ['$it.n', '07'] }), {}, ['wd']],
  textApartAtNumber: [over({ $ne: ['$it.n', '5'] }), {}, ['wd', 'wl', 'wn']],
  textsBelowAtNumber: [over({ $lt: ['$it.n', '1'] }), {}, ['wd']],
  textsAboveAtNumber: [over({ $gt: ['$it.n', '10'] }), {}, ['wl', 'wn', 'wq']],
  externalTextAtNumber: [over({ $eq: ['$it.n', '$x'] }), { x: '7' }, []],
  externalSameTextAtNumber: [over({ $eq: ['$it.n', '$x'] }), { x: '07' }, ['wd']],
  externalNumberAtNumber: [over({ $eq: ['$it.n', '$x'] }), { x: 7 }, []],
  externalTextsBelowAtNumber: [over({ $lt: ['$it.n', '$x'] }), { x: '1' }, ['wd']],
  externalNumbersBelowAtNumber: [over({ $lt: ['$it.n', '$x'] }), { x: 2 }, []],
  externalTextApartAtNumber: [over({ $ne: ['$it.n', '$x'] }), { x: '07' }, ['wl', 'wn', 'wq']],
  externalSpellingApartAtNumber: [over({ $ne: ['$it.n', '$x'] }), { x: '7' }, ['wd', 'wl', 'wn', 'wq']],
  textsListAtNumber: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: ['7', '5'] }, ['wq']],
  sameTextsListAtNumber: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: ['07', 3] }, ['wd']],
  textsSeqAtNumber: [over({ $eq: ['$it.n', { $seq: ['7', '07'] }] }), {}, ['wd']],
  longTextAtNumber: [over({ $eq: ['$it.n', '9007199254740993'] }), {}, ['wl']],
  externalLongTextAtNumber: [over({ $eq: ['$it.n', '$x'] }), { x: '9007199254740993' }, ['wl']],
  longTextsListAtNumber: [over({ $eq: ['$it.n', '$ids[*]'] }), { ids: ['9007199254740993', 1] }, ['wl']],
  longTextsSeqAtInteger: [over({ $eq: ['$it.i', { $seq: ['9007199254740993', '7'] }] }), {}, ['wj', 'wl']],
  longTextApartAtNumber: [over({ $not: { $eq: ['$it.n', '$ids[*]'] } }), { ids: ['9007199254740993'] }, ['wd', 'wf', 'wi', 'wj', 'wn', 'wq', 'ws', 'wt']],
  textAtInteger: [over({ $eq: ['$it.i', '7'] }), {}, ['wj']],
  sameTextAtInteger: [over({ $eq: ['$it.i', '07'] }), {}, ['wi']],
  textAtBoolean: [over({ $eq: ['$it.b', '1'] }), {}, ['wj']],
  otherTextAtBoolean: [over({ $eq: ['$it.b', '01'] }), {}, ['wi']],
  externalTextsBelowAtInteger: [over({ $lt: ['$it.i', '$x'] }), { x: '1' }, ['wi']],
};
/**
 * What the SQLite plan of a case of {@link ACROSS} seeks: each pattern its
 * narrative matches, none of which a table scan outside a subquery does.
 * A number at the string member seeks the column's texts of numbers, a
 * string's equality at a number member that column's own seek, and an
 * ordering of strings there the rows a subquery finds by their identity.
 */
const SEEKS = {
  numberAtString: [/SEARCH c USING INDEX c_by_s \(gx_s>\? AND gx_s<\?\)/],
  externalNumberAtString: [/c_by_s \(gx_s=\?\)/, /c_by_s \(gx_s>\? AND gx_s<\?\)/],
  externalTextAtString: [/c_by_s \(gx_s=\?\)/, /c_by_s \(gx_s>\? AND gx_s<\?\)/],
  externalBelowAtString: [/c_by_s \(gx_s<\?\)/, /c_by_s \(gx_s>\? AND gx_s<\?\)/],
  textsListAtString: [/c_by_s \(gx_s=\?\)/, /c_by_s \(gx_s>\? AND gx_s<\?\)/],
  numbersSeqAtString: [/SEARCH c USING INDEX c_by_s \(gx_s>\? AND gx_s<\?\)/],
  sameTextAtNumber: [/SEARCH c USING INDEX c_by_n \(gx_n=\?\)/],
  externalTextAtNumber: [/INDEX 1; SEARCH c USING INDEX c_by_n \(gx_n=\?\); INDEX 2; SEARCH c USING INDEX c_by_n \(gx_n=\?\)/],
  externalNumbersBelowAtNumber: [/INTEGER PRIMARY KEY \(rowid=\?\)/, /SEARCH c USING INDEX c_by_n \(gx_n<\?\)/],
  textsListAtNumber: [/c_by_n \(gx_n=\?\).*c_by_n \(gx_n=\?\)/],
  textsSeqAtNumber: [/c_by_n \(gx_n=\?\)/],
  longTextAtNumber: [/SEARCH c USING INDEX c_by_n \(gx_n=\?\)/],
  longTextsListAtNumber: [/c_by_n \(gx_n=\?\).*c_by_n \(gx_n=\?\)/],
  longTextsSeqAtInteger: [/c_by_i \(gx_i=\?\)/],
  sameTextAtInteger: [/SEARCH c USING INDEX c_by_i \(gx_i=\?\)/],
  otherTextAtBoolean: [/SEARCH c USING INDEX c_by_b \(gx_b=\?\)/],
};
/**
 * The cases of {@link ACROSS} a store that validates its writes answers
 * with no row read: the member holds its own kind alone there, so a literal
 * of the other kind, or a list of such literals, equals no document.
 */
const EXCLUDED = new Set(['numberAtString', 'numberFirstAtString', 'numbersSeqAtString', 'textAtNumber', 'sameTextAtNumber',
  'textsSeqAtNumber', 'longTextAtNumber', 'longTextsSeqAtInteger', 'textAtInteger', 'sameTextAtInteger']);
/**
 * What the SQLite plan of a case of {@link ACROSS} seeks on a store that
 * validates its writes: an external list is tested at the member's own kind
 * alone, so the other kind's seek is gone.
 */
const VALIDATED_SEEKS = { ...SEEKS, textsListAtString: [/c_by_s \(gx_s=\?\)/], textsListAtNumber: [/c_by_n \(gx_n=\?\)/],
  longTextsListAtNumber: [/c_by_n \(gx_n=\?\)/] };

/** Answered as the residual answers, whatever the store holds. */
const DIFFERENCES = {
  numberApart: over({ $and: [{ $ne: ['$it.n', 5] }, { $ne: ['$it.n', 's1'] }, { $lt: ['$it.n', 9] }] }),
  stringApart: over({ $and: [{ $ne: ['$it.s', 's5'] }, { $ne: ['$it.s', 7] }, { $lt: ['$it.s', 's2'] }] }),
};

/**
 * Open a store over a driver, validating its writes or not, and write what it holds.
 * @param {() => any} driver @param {boolean} validating
 */
async function filled(driver, validating) {
  const validator = new JarenValidator();
  const store = await openStore(MODEL, {
    driver: driver(), ...(validating ? { compileSchema: (/** @type {any} */ schema) => validator.compile(schema) } : {}),
  });
  await store.transaction(async (/** @type {any} */ tx) => {
    for (const doc of validating ? CONFORMING : [...CONFORMING, ...UNVALIDATED]) await tx.collection('c').put(doc);
  });
  return store;
}

/**
 * Every case's answer on one collection: the expected one, and the residual's.
 * @param {any} c @param {Set<string>} held - the ids of the documents of the other kind it holds
 */
async function answersAlike(c, held) {
  for (const [name, [document, externals, conforming, other]] of Object.entries(CASES)) {
    const answer = await c.execute(document, { externals });
    const expected = [...conforming, ...other.filter((/** @type {string} */ id) => held.has(id))];
    assert.deepEqual(answer, expected.length === 1 ? expected[0] : expected, name);
    assert.deepEqual(answer, await c.execute(document, { externals, pushdown: false }), `${name}: as the residual`);
  }
  for (const [name, document] of Object.entries(DIFFERENCES))
    assert.deepEqual(await c.execute(document), await c.execute(document, { pushdown: false }), name);
  for (const [name, [document, externals, found]] of Object.entries(ACROSS)) {
    const answer = [await c.execute(document, { externals })].flat().filter((/** @type {any} */ id) => id !== undefined);
    assert.deepEqual(answer.filter((/** @type {string} */ id) => id.startsWith('w')),
      found.filter((/** @type {string} */ id) => held.has(id)), name);
    assert.deepEqual(await c.execute(document, { externals }), await c.execute(document, { externals, pushdown: false }), `${name}: as the residual`);
  }
}

describe('SQLite: a member of one type compared with a list of both kinds', () => {
  for (const validating of [true, false]) {
    it(validating ? 'answers on a store that validates its writes' : 'finds the document of the other kind a store that validates nothing holds', async () => {
      const store = await filled(() => nodeDriver(), validating);
      try {
        const c = store.collection('c');
        await answersAlike(c, validating ? new Set() : new Set(UNVALIDATED.map((doc) => doc.id)));
        const seeks = /** @type {Record<string, RegExp[]>} */ (validating ? VALIDATED_SEEKS : SEEKS);
        for (const [name, [document, externals]] of Object.entries(ACROSS)) {
          const plan = await c.explain(document, { externals });
          assert.equal(plan.mode, 'native', name);
          // a store that validates its writes holds no document of the other kind: the statement's filter is false
          assert.equal(/ WHERE 0 ORDER BY /.test(plan.sql), validating && EXCLUDED.has(name), `${name}: ${plan.sql}`);
          if (validating && EXCLUDED.has(name)) continue;
          for (const seek of seeks[name] ?? []) assert.match(plan.scanNarrative, seek, `${name}: ${plan.scanNarrative}`);
          if (name in seeks) assert.doesNotMatch(plan.scanNarrative.replace(/LIST SUBQUERY \d+; SCAN c\b/, ''), /\bSCAN c\b/, `${name}: ${plan.scanNarrative}`);
        }
        // a list without a number reads no row of the number branch: whether
        // it holds one is a constant of the call, ahead of the seek; a store
        // that validates its writes has no number branch at a string member
        const strings = await c.explain(ACROSS.textsListAtString[0], { externals: ACROSS.textsListAtString[1] });
        if (validating) assert.doesNotMatch(strings.sql, /"gx_s" >= '-'/);
        else assert.match(strings.sql, /\? = 'true' AND "gx_s" >= '-' AND "gx_s" < ':'/);
        // an ordering of strings at a number member keeps to the rows holding a string
        const below = await c.explain(ACROSS.externalTextsBelowAtNumber[0], { externals: ACROSS.externalTextsBelowAtNumber[1] });
        assert.match(below.sql, /"rowid" IN \(SELECT "rowid" FROM "c" WHERE typeof\(\?\) = 'text' AND json_type\("doc", '\$\."n"'\) = 'text' AND /);
      }
      finally { await store.close(); }
    });
  }
});

describe('PostgreSQL: a member of one type compared with a list of both kinds', { skip: !url && 'JAREN_PG_URL is not set' }, () => {
  /** @type {any} */
  let admin;
  /** @type {any[]} */
  const pools = [];
  const schemaOf = (/** @type {boolean} */ validating) => `jaren_mixed_kind_${validating ? 'v' : 'n'}_${process.pid}`;

  before(async () => {
    const pg = (await import('pg')).default;
    admin = new pg.Client({ connectionString: url });
    await admin.connect();
  });
  after(async () => {
    for (const pool of pools) await pool.end().catch(() => {});
    if (admin) {
      try { for (const validating of [true, false]) await admin.query(`DROP SCHEMA IF EXISTS "${schemaOf(validating)}" CASCADE`); }
      finally { await admin.end(); }
    }
  });

  for (const validating of [true, false]) {
    it(validating ? 'answers on a store that validates its writes, seeking the member\'s index'
      : 'finds the document of the other kind a store that validates nothing holds, seeking the member\'s index', async () => {
      const pg = (await import('pg')).default;
      const schema = schemaOf(validating);
      await admin.query(`CREATE SCHEMA "${schema}"`);
      // costed with sequential scans off: the index is usable, not merely chosen at this table's size
      const pool = new pg.Pool({ connectionString: url, max: 1, options: '-c enable_seqscan=off' });
      pools.push(pool);
      const store = await filled(() => postgresDriver(pool, { schema }), validating);
      try {
        await admin.query(`ANALYZE "${schema}"."c"`);
        const c = store.collection('c');
        await answersAlike(c, validating ? new Set() : new Set(UNVALIDATED.map((doc) => doc.id)));
        if (!validating) {
          await store.transaction(async (/** @type {any} */ tx) => { for (const doc of OTHER_KIND) await tx.collection('c').put(doc); });
          await answersAlike(c, new Set([...UNVALIDATED, ...OTHER_KIND].map((doc) => doc.id)));
        }
        for (const [name, [document, externals]] of Object.entries(CASES)) {
          const plan = await c.explain(document, { externals });
          assert.equal(plan.mode, 'native', name);
          assert.match(plan.scanNarrative, /Bitmap Index Scan on c_by_[ns]\b|Index (Only )?Scan using c_by_[ns] on c\b/, `${name}: ${plan.scanNarrative}`);
          assert.doesNotMatch(plan.scanNarrative, /Seq Scan on c(?!\w| interval_row)/, `${name}: ${plan.scanNarrative}`);
          // the other kind's branch stands beside the member's column read NULL, which every document
          // without the member is too; a store that validates its writes holds no such kind, so has no such branch
          if (validating) assert.doesNotMatch(plan.sql, /"gx_[ns]" IS NULL/, `${name}: ${plan.sql}`);
        }
        if (!validating) {
          const numbers = await c.explain(CASES.numberMember[0], { externals: CASES.numberMember[1] });
          assert.match(numbers.sql, /"gx_n" IS NULL/, numbers.sql);
        }
      }
      finally { await store.close(); }
    });
  }
});

describe('SQLite: an entity member compared with a literal or a list of the other kind', () => {
  const ENTITY_MODEL = { $model: '0.1', entities: { Item: { schema: { type: 'object', properties: {
    id: { type: 'string', 'x-entity': { key: true } }, p: { type: 'object', properties: { t: { type: 'string' } } } } } } } };
  const over = (/** @type {any} */ where) => ({ $for: { it: '$.Item[*]' }, $where: where, $orderby: ['$it.id'], $return: '$it.id' });
  for (const validating of [true, false]) {
    it(validating ? 'equals nothing of the other kind on a store that validates its writes'
      : 'finds the member of the other kind a store that validates nothing holds', async () => {
      const validator = new JarenValidator();
      const store = await openStore(ENTITY_MODEL, { driver: nodeDriver(),
        ...(validating ? { compileSchema: (/** @type {any} */ schema) => validator.compile(schema) } : {}) });
      try {
        await store.entity('Item').create({ id: 'a', p: { t: 'x' } });
        if (!validating) await store.entity('Item').create({ id: 'n', p: { t: 1 } });
        for (const where of [{ $eq: ['$it.p.t', 1] }, { $eq: ['$it.p.t', { $seq: [1, 'y'] }] }, { $not: { $ne: ['$it.p.t', 1] } }]) {
          const answer = [await store.execute(over(where))].flat().filter((/** @type {any} */ id) => id !== undefined);
          assert.deepEqual(answer, validating ? [] : ['n'], JSON.stringify(where));
          assert.deepEqual(await store.execute(over(where)), await store.execute(over(where), { pushdown: false }), `${JSON.stringify(where)}: as the residual`);
        }
        // a store that validates its writes reads no row for a literal of the kind the member never holds
        const plan = await store.explain(over({ $eq: ['$it.p.t', 1] }));
        assert.equal(plan.mode, 'native');
        assert.equal(/ WHERE 0 ORDER BY /.test(plan.sql), validating, plan.sql);
      }
      finally { await store.close(); }
    });
  }
});

describe('SQLite: two entity members compared on a store that validates nothing', () => {
  it('answers as the engine does over values of every kind at a document member, beside another or a column', async () => {
    const MODEL_AB = { $model: '0.1', entities: { Item: { schema: { type: 'object', properties: {
      id: { type: 'string', 'x-entity': { key: true } },
      c: { type: 'string' }, p: { type: 'object', properties: { a: { type: 'string' }, b: { type: 'string' } } } } } } } };
    const store = await openStore(MODEL_AB, { driver: nodeDriver() });
    try {
      const values = ['x', '1', 1, 5, true, null, 'y', 0.5, { k: 1 }, [1, 2]];
      let at = 0;
      // the column c holds the text its codec writes; the document members hold any value
      for (const a of values) for (const b of values) await store.entity('Item').create({ id: `r${String(at++).padStart(2, '0')}`, c: ['1', 'x', 'y'][at % 3], p: { a, b } });
      for (const op of ['$eq', '$ne', '$lt', '$le', '$gt', '$ge']) {
        for (const where of [{ [op]: ['$it.p.a', '$it.p.b'] }, { $not: { [op]: ['$it.p.a', '$it.p.b'] } },
          { [op]: ['$it.c', '$it.p.b'] }, { $not: { [op]: ['$it.c', '$it.p.b'] } }]) {
          const query = { $for: { it: '$.Item[*]' }, $where: where, $orderby: ['$it.id'], $return: '$it.id' };
          // each member tested by the family of its value, in SQL
          assert.equal((await store.explain(query)).mode, 'native', JSON.stringify(where));
          assert.deepEqual(await store.execute(query), await store.execute(query, { pushdown: false }), JSON.stringify(where));
        }
      }
    }
    finally { await store.close(); }
  });

  it('reads a calendar member beside a document member off the document, in SQL, as the engine does', async () => {
    const MODEL_AT = { $model: '0.1', entities: { E: { schema: { type: 'object', required: ['id'], properties: {
      id: { type: 'string', 'x-entity': { key: true } },
      at: { type: 'string', format: 'date-time', 'x-entity': { column: 'integer' } },
      meta: { type: 'object', properties: { s: { type: 'string' } } } } } } } };
    const store = await openStore(MODEL_AT, { driver: nodeDriver() });
    try {
      const stamps = ['2026-01-01T00:00:00.000Z', '2026-02-01T00:00:00.000Z'];
      const values = [...stamps, 'x', 5, true, null, { k: 1 }];
      let at = 0;
      for (const stamp of stamps) for (const s of values) await store.entity('E').create({ id: `r${String(at++).padStart(2, '0')}`, at: stamp, meta: { s } });
      for (const op of ['$eq', '$ne', '$lt', '$le', '$gt', '$ge']) {
        for (const where of [{ [op]: ['$it.at', '$it.meta.s'] }, { [op]: ['$it.meta.s', '$it.at'] }, { $not: { [op]: ['$it.at', '$it.meta.s'] } }]) {
          const query = { $for: { it: '$.E[*]' }, $where: where, $orderby: ['$it.id'], $return: '$it.id' };
          assert.equal((await store.explain(query)).mode, 'native', JSON.stringify(where));
          assert.deepEqual(await store.execute(query), await store.execute(query, { pushdown: false }), JSON.stringify(where));
        }
      }
    }
    finally { await store.close(); }
  });
});
