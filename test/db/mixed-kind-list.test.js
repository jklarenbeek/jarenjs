//@ts-check
/**
 * @file A member of one type compared with a list holding both strings and
 * numbers — an external's items or a `$seq` of literals — answers alike on
 * SQLite and on PostgreSQL, on a store that validates its writes and on one
 * that validates nothing and so holds a null at the member, or a string that
 * spells a number at a number member: that document is found. On PostgreSQL
 * such a store holds any string at a number member and a number at a string
 * member, and those are found too (a SQLite table refuses a string that
 * spells no number at a number member's column, and holds a number at a
 * string member's column as its text). On PostgreSQL the branch of the other
 * kind stands beside the member's column read NULL, which is what a document
 * of that kind is there, so the member's index seeks both branches and no
 * statement reads every document. Every answer equals the residual's.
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
      key: '/id', schema: { type: 'object', properties: { id: { type: 'string' }, n: { type: 'number' }, s: { type: 'string' } } },
      indexes: [{ name: 'by_n', path: '$.n' }, { name: 'by_s', path: '$.s' }],
    },
  },
};
const ROWS = 400;
/** @param {any} where */
const over = (where) => ({ $for: { it: '$[*]' }, $where: where, $orderby: ['$it.id'], $return: '$it.id' });
/** What both stores hold: documents of the member's own type, and one without either member. */
const CONFORMING = [...Array.from({ length: ROWS }, (_, g) => ({ id: `r${g}`, n: g, s: `s${g}` })), { id: 'none' }];
/** What only a store that validates nothing holds: a null at each member, and a string that spells a number at the number member. */
const UNVALIDATED = [{ id: 'nul', n: null, s: null }, { id: 'wq', n: '5' }];
/** What a PostgreSQL store that validates nothing holds beside: each member of the other kind. */
const OTHER_KIND = [{ id: 'wn', n: 's1' }, { id: 'ws', s: 7 }];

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
}

describe('SQLite: a member of one type compared with a list of both kinds', () => {
  for (const validating of [true, false]) {
    it(validating ? 'answers on a store that validates its writes' : 'finds the document of the other kind a store that validates nothing holds', async () => {
      const store = await filled(() => nodeDriver(), validating);
      try { await answersAlike(store.collection('c'), validating ? new Set() : new Set(['wq'])); }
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
        await answersAlike(c, validating ? new Set() : new Set(['wq']));
        if (!validating) {
          await store.transaction(async (/** @type {any} */ tx) => { for (const doc of OTHER_KIND) await tx.collection('c').put(doc); });
          await answersAlike(c, new Set(['wq', 'wn', 'ws']));
        }
        for (const [name, [document, externals]] of Object.entries(CASES)) {
          const plan = await c.explain(document, { externals });
          assert.equal(plan.mode, 'native', name);
          assert.match(plan.scanNarrative, /Bitmap Index Scan on c_by_[ns]\b|Index (Only )?Scan using c_by_[ns] on c\b/, `${name}: ${plan.scanNarrative}`);
          assert.doesNotMatch(plan.scanNarrative, /Seq Scan on c(?!\w| interval_row)/, `${name}: ${plan.scanNarrative}`);
        }
      }
      finally { await store.close(); }
    });
  }
});
