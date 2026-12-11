//@ts-check
/**
 * @file A tick whose backlog is longer than one search reads (JOBS-FORMAT
 * §11, A backlog of any length): the occurrences before the span read from
 * the tick backwards are counted, by the rule's step where its occurrences
 * are one step apart and by the instants they bind to otherwise (BY parts,
 * a series' RDATEs, EXDATEs and overrides, a sub-daily rule in a zone,
 * `reject` where it binds every slot), so the schedule's counts and the
 * tick's `skipped` are those the whole backlog read at once answers; where
 * they are not counted, the tick still fires what `missed` says and
 * `counts.uncounted` says it passed some uncounted. Each test body runs on
 * SQLite and, where JAREN_PG_URL names a server, on PostgreSQL, answering
 * the same values.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { openStore } from '@jarenjs/db';
import { nodeDriver } from '@jarenjs/db/node';
import { postgresDriver } from '@jarenjs/db/postgres';
import { jobSchedules } from '@jarenjs/db/schedules';
import { createRuntime } from '@jarenjs/core/runtime';
import { compileRecurrence, dateValue, defineSeries, floatingValue, utcValue, zonedValue } from '@jarenjs/core/calendar';
import { createIntlZoneProvider } from '@jarenjs/locales/intl-zones';
import { model, ZONE } from './schedules-scenario.js';

const url = process.env.JAREN_PG_URL;
const MINUTE = 60000;
const DAY = 86400000;
const provider = createIntlZoneProvider({ revision: 'host ICU' });
/** The policies every case writes a schedule under. */
const POLICIES = /** @type {const} */ ([['skip', 'skip', null], ['once', 'once', null], ['catchup', { catchUp: 3 }, null], ['late', { catchUp: 3 }, 2 * DAY]]);

/** @type {any} */
let pool = null;
let serial = 0;
before(async () => {
  if (!url) return;
  const pg = (await import('pg')).default;
  pool = new pg.Pool({ connectionString: url, max: 3 });
});
after(async () => { await pool?.end(); });

/**
 * Write one schedule per policy at `created`, tick at each of `ticks`, and
 * answer what each tick fired and skipped and where each schedule stands.
 * @param {'sqlite' | 'postgres'} engine
 * @param {{ series: any, zone?: string, limits?: Record<string, number> }} spec
 * @param {number} created
 * @param {number[]} ticks
 * @param {typeof POLICIES | [string, any, number | null][]} [policies]
 */
async function transcript(engine, spec, created, ticks, policies = POLICIES) {
  const schema = `jaren_backlog_${process.pid}_${serial++}`;
  const clock = { at: created };
  const now = () => clock.at;
  if (engine === 'postgres') await pool.query(`CREATE SCHEMA "${schema}"`);
  const driver = engine === 'sqlite' ? nodeDriver() : postgresDriver(pool, { schema });
  const store = await openStore(model, { driver, runtime: createRuntime({ zoneProvider: provider, now }),
    jobs: { now, random: () => 0, schedules: jobSchedules() } });
  try {
    for (const [id, missed, latenessMs] of policies)
      await store.jobs.schedule({ id, kind: 'k', ...spec, missed, ...(latenessMs === null ? {} : { latenessMs }) });
    const answers = [];
    for (const at of ticks) {
      clock.at = at;
      const tick = await store.jobs.tick();
      answers.push({ fired: [...tick.fired].sort(), skipped: tick.skipped });
    }
    const records = (await store.jobs.schedules()).map((/** @type {any} */ r) =>
      [r.id, r.state, r.counts, r.lastRecurrenceId, r.nextRecurrenceId]);
    const stalls = (await store.jobs.schedules()).map((/** @type {any} */ r) => r.stall === null ? null : [r.stall.code ?? r.stall.limit, r.stall.recurrenceId]);
    return { answers, records, stalls };
  }
  finally {
    try { await store.close(); }
    finally { if (engine === 'postgres') await pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`); }
  }
}

const daily = compileRecurrence({ dtstart: zonedValue('2026-03-01', '09:00', ZONE), rrule: 'FREQ=DAILY' });
/** 09:00 in Amsterdam on a 2026 date before 29 March or after 25 October (UTC+1), or between them (UTC+2). */
const nine = (/** @type {number} */ month, /** @type {number} */ day) => {
  const summer = (month > 3 || (month === 3 && day >= 29)) && (month < 10 || (month === 10 && day < 25));
  return Date.UTC(2026, month - 1, day, summer ? 7 : 8);
};

/**
 * The cases whose backlog a tight `maxOccurrences` makes the tick read
 * backwards, each beside the same schedule under the default limits, which
 * reads its backlog whole: [name, spec, created, ticks].
 * @type {[string, { series: any, zone?: string }, number, number[]][]}
 */
const COUNTED = [
  // across 29 March: on the occurrence, a millisecond before it, half an hour after it
  ['zoned DAILY, ticked on an occurrence', { series: daily }, nine(3, 1), [nine(3, 1), nine(4, 30)]],
  ['zoned DAILY, ticked just before one', { series: daily }, nine(3, 1), [nine(3, 1), nine(4, 30) - 1]],
  ['zoned DAILY, ticked between two', { series: daily }, nine(3, 1), [nine(3, 1), nine(4, 30) + 30 * MINUTE]],
  // the first tick reads from the schedule's creation, inclusive
  ['zoned DAILY, first ticked after its backlog', { series: daily }, nine(3, 1), [nine(4, 30)]],
  // across 25 October
  ['zoned DAILY across the October transition', { series: compileRecurrence({ dtstart: zonedValue('2026-10-01', '09:00', ZONE), rrule: 'FREQ=DAILY;INTERVAL=2' }) },
    nine(10, 1), [nine(10, 1), nine(12, 30) - 1]],
  // 02:30 does not exist on 29 March: the slot binds after the gap
  ['floating DAILY in the spring gap', { series: compileRecurrence({ dtstart: floatingValue('2026-03-01', '02:30'), rrule: 'FREQ=DAILY' }), zone: ZONE },
    Date.UTC(2026, 2, 1, 1, 30), [Date.UTC(2026, 2, 1, 1, 30), Date.UTC(2026, 4, 1)]],
  // Apia skipped 30 December 2011 whole: the day's slot binds where 31 December's does
  ['zoned DAILY over a skipped day', { series: compileRecurrence({ dtstart: zonedValue('2011-12-01', '09:00', 'Pacific/Apia'), rrule: 'FREQ=DAILY' }) },
    Date.UTC(2011, 11, 1, 19), [Date.UTC(2011, 11, 1, 19), Date.UTC(2012, 0, 20, 20)]],
  ['date WEEKLY', { series: compileRecurrence({ dtstart: dateValue('2026-01-05'), rrule: 'FREQ=WEEKLY' }), zone: ZONE },
    Date.UTC(2026, 0, 4, 23), [Date.UTC(2026, 0, 4, 23), Date.UTC(2026, 11, 1)]],
  ['utc MINUTELY;INTERVAL=7', { series: compileRecurrence({ dtstart: utcValue('2026-03-20T12:00:00Z'), rrule: 'FREQ=MINUTELY;INTERVAL=7' }) },
    Date.UTC(2026, 2, 20, 12), [Date.UTC(2026, 2, 20, 12), Date.UTC(2026, 2, 23, 12, 3)]],
  // the occurrences are not one step apart: counted by the instants they bind to
  ['zoned DAILY;BYDAY=MO,WE,FR across 29 March', { series: compileRecurrence({ dtstart: zonedValue('2026-03-02', '09:00', ZONE),
    rrule: 'FREQ=DAILY;BYDAY=MO,WE,FR' }) }, nine(3, 2), [nine(3, 2), nine(6, 1) + MINUTE]],
  ['utc MONTHLY on the last Friday', { series: compileRecurrence({ dtstart: utcValue('2026-01-30T12:00:00Z'), rrule: 'FREQ=MONTHLY;BYDAY=-1FR' }) },
    Date.UTC(2026, 0, 30, 12), [Date.UTC(2026, 0, 30, 12), Date.UTC(2028, 5, 1)]],
  ['date YEARLY on 29 February', { series: compileRecurrence({ dtstart: dateValue('1980-02-29'), rrule: 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=29' }), zone: ZONE },
    Date.UTC(1980, 1, 28, 23), [Date.UTC(1980, 1, 28, 23), Date.UTC(2072, 2, 1)]],
  // the gap moves 02:00 and 02:30 on 29 March past 03:00
  ['floating HOURLY;BYMINUTE=0,30 across the spring gap', { series: compileRecurrence({ dtstart: floatingValue('2026-03-27', '00:00'),
    rrule: 'FREQ=HOURLY;BYMINUTE=0,30' }), zone: ZONE }, Date.UTC(2026, 2, 26, 23), [Date.UTC(2026, 2, 26, 23), Date.UTC(2026, 2, 31, 9, 10)]],
  ['zoned MINUTELY;INTERVAL=7 across the autumn fold', { series: compileRecurrence({ dtstart: zonedValue('2026-10-24', '00:00', ZONE),
    rrule: 'FREQ=MINUTELY;INTERVAL=7' }) }, Date.UTC(2026, 9, 23, 22), [Date.UTC(2026, 9, 23, 22), Date.UTC(2026, 9, 26, 3)]],
  ['zoned DAILY with an RDATE, an EXDATE and overrides', { series: defineSeries({ uid: 'x', base: daily,
    rdates: [zonedValue('2026-03-14', '15:00', ZONE)], exdates: [zonedValue('2026-03-10', '09:00', ZONE)],
    overrides: [{ recurrenceId: '2026-03-12T09:00:00', status: 'moved', start: zonedValue('2026-03-13', '18:00', ZONE) },
      { recurrenceId: '2026-03-20T09:00:00', status: 'cancelled' },
      { recurrenceId: '2026-04-01T09:00:00', status: 'moved', start: zonedValue('2026-05-03', '09:00', ZONE) }] }) },
  nine(3, 1), [nine(3, 1), nine(4, 30)]],
  ['utc DAILY;BYHOUR=6,18 moved two hours from 10 March on', { series: defineSeries({ uid: 'x',
    base: compileRecurrence({ dtstart: utcValue('2026-03-01T06:00:00Z'), rrule: 'FREQ=DAILY;BYHOUR=6,18' }),
    overrides: [{ recurrenceId: '2026-03-10T06:00:00Z', status: 'moved', start: utcValue('2026-03-10T08:00:00Z'), range: 'THISANDFUTURE' }] }) },
  Date.UTC(2026, 2, 1, 6), [Date.UTC(2026, 2, 1, 6), Date.UTC(2026, 3, 2, 9)]],
  // 09:00 is never in a gap or fold: `reject` binds every slot
  ['zoned DAILY under reject', { series: compileRecurrence({ dtstart: zonedValue('2026-03-01', '09:00', ZONE), rrule: 'FREQ=DAILY', policy: 'reject' }) },
    nine(3, 1), [nine(3, 1), nine(4, 30)]],
];

for (const engine of /** @type {const} */ (['sqlite', 'postgres'])) {
  describe(`a backlog read from the tick backwards, on ${engine}`, { skip: engine === 'postgres' && !url && 'JAREN_PG_URL is not set' }, () => {
    for (const [name, spec, created, ticks] of COUNTED) {
      it(`${name}: counts what the whole backlog read at once counts`, async () => {
        const whole = await transcript(engine, spec, created, ticks);
        const backwards = await transcript(engine, { ...spec, limits: { maxOccurrences: 20 } }, created, ticks);
        assert.deepEqual(backwards, whole);
        // more were due than the tight limit reads at once: the tick read them backwards
        const skip = /** @type {any} */ (whole.records.find(([id]) => id === 'skip'));
        assert.ok(skip[2].fired + skip[2].skipped > 20 + ticks.length, JSON.stringify(skip));
        for (const [, state, counts] of backwards.records) {
          assert.equal(state, 'active');
          assert.equal(counts.uncounted, undefined);
        }
      });
    }

    it('counts 58 passed over the 60 days a DAILY schedule in Amsterdam was not ticked, across 29 March', async () => {
      const { answers, records } = await transcript(engine, { series: daily, limits: { maxOccurrences: 20 } }, nine(3, 1), [nine(3, 1), nine(4, 30) + 30 * MINUTE]);
      assert.deepEqual(answers[1], {
        fired: ['catchup@2026-04-27T09:00:00', 'catchup@2026-04-28T09:00:00', 'catchup@2026-04-29T09:00:00', 'catchup@2026-04-30T09:00:00',
          'late@2026-04-29T09:00:00', 'late@2026-04-30T09:00:00',
          'once@2026-04-29T09:00:00', 'once@2026-04-30T09:00:00', 'skip@2026-04-30T09:00:00'],
        // 60 due: catchup skips 56, once 58, skip 59; late fires none due more than two days before the tick
        skipped: 56 + 58 + 58 + 59,
      });
      assert.deepEqual(records, [
        ['catchup', 'active', { fired: 5, skipped: 56 }, '2026-04-30T09:00:00', '2026-05-01T09:00:00'],
        ['late', 'active', { fired: 3, skipped: 58 }, '2026-04-30T09:00:00', '2026-05-01T09:00:00'],
        ['once', 'active', { fired: 3, skipped: 58 }, '2026-04-30T09:00:00', '2026-05-01T09:00:00'],
        ['skip', 'active', { fired: 2, skipped: 59 }, '2026-04-30T09:00:00', '2026-05-01T09:00:00'],
      ]);
    });

    it('reads on from a cut before a gap \'reject\' refuses, firing what the whole read fires and stalling at the gap', async () => {
      const series = compileRecurrence({ dtstart: floatingValue('2026-03-01', '02:30'), rrule: 'FREQ=DAILY' });
      const created = Date.UTC(2026, 2, 1, 1, 30);
      const ticks = [created, Date.UTC(2026, 4, 1)];
      /** @type {[string, any, number | null][]} */
      const policies = [...POLICIES, ['week', { catchUp: 6 }, null], ['month', { catchUp: 30 }, null]];
      const spec = { series, zone: ZONE, policy: 'reject' };
      const whole = await transcript(engine, spec, created, ticks, policies);
      const march = (/** @type {number} */ day) => `2026-03-${String(day).padStart(2, '0')}T02:30:00`;
      const span = (/** @type {string} */ id, /** @type {number} */ first) =>
        Array.from({ length: 29 - first }, (_, i) => `${id}@${march(first + i)}`);
      // a cut after 20 of the 27 due, and after 10, which reads on twice; ticked before the gap too,
      // where the read on from the cut ends at the next occurrence and the schedule stays active
      const between = [created, Date.UTC(2026, 2, 25, 12), Date.UTC(2026, 2, 28, 12), Date.UTC(2026, 4, 1)];
      const wholeBetween = await transcript(engine, spec, created, between, policies);
      assert.deepEqual(wholeBetween.answers[1].fired.filter((id) => id.startsWith('week@')), span('week', 19).slice(0, 7));
      for (const maxOccurrences of [20, 10]) {
        const tight = await transcript(engine, { ...spec, limits: { maxOccurrences } }, created, ticks, policies);
        assert.deepEqual(tight, whole);
        const tightBetween = await transcript(engine, { ...spec, limits: { maxOccurrences } }, created, between, policies);
        assert.deepEqual(tightBetween, wholeBetween);
      }
      // 2-28 March are due at the second tick, 29 March never happens
      assert.deepEqual(whole.answers[1], {
        fired: [...span('catchup', 25), ...span('month', 2), ...span('once', 27), ...span('skip', 28), ...span('week', 22)],
        skipped: 23 + 27 + 25 + 26 + 0 + 20,
      });
      assert.deepEqual(whole.records, [
        ['catchup', 'stalled', { fired: 5, skipped: 23 }, march(28), null],
        ['late', 'stalled', { fired: 1, skipped: 27 }, march(28), null],
        ['month', 'stalled', { fired: 28, skipped: 0 }, march(28), null],
        ['once', 'stalled', { fired: 3, skipped: 25 }, march(28), null],
        ['skip', 'stalled', { fired: 2, skipped: 26 }, march(28), null],
        ['week', 'stalled', { fired: 8, skipped: 20 }, march(28), null],
      ]);
      assert.deepEqual(whole.stalls, Array(6).fill(['JY0002', march(29)]));
    });

    it('counts the backlogs it once passed uncounted, and passes one with an RDATE in another zone uncounted', async () => {
      for (const series of [
        compileRecurrence({ dtstart: utcValue('2026-03-20T12:00:00Z'), rrule: 'FREQ=HOURLY;BYMINUTE=0,30' }),
        // the hours a BYHOUR leaves out are slots one hour apart that are no occurrences
        compileRecurrence({ dtstart: utcValue('2026-03-20T00:00:00Z'), rrule: 'FREQ=HOURLY;BYHOUR=0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20' }),
        // a sub-daily slot in a zone's gap binds past the slots after it
        compileRecurrence({ dtstart: zonedValue('2026-03-27', '00:00', ZONE), rrule: 'FREQ=MINUTELY;INTERVAL=7' }),
        // an excluded date is a slot that is no occurrence
        defineSeries({ uid: 'x', base: compileRecurrence({ dtstart: utcValue('2026-03-20T12:00:00Z'), rrule: 'FREQ=HOURLY' }),
          exdates: [utcValue('2026-03-28T12:00:00Z')] }),
      ]) {
        const created = Date.UTC(2026, 2, 26, 23);
        const ticks = [created, created + 5 * DAY];
        const whole = await transcript(engine, { series }, created, ticks);
        // the span a tick reads backwards is 64 hours past the tick for an hourly rule: 100 occurrences hold it
        const backwards = await transcript(engine, { series, limits: { maxOccurrences: 100 } }, created, ticks);
        assert.deepEqual(backwards, whole);
        for (const [, , counts] of backwards.records) assert.equal(counts.uncounted, undefined);
        assert.ok(whole.answers[1].skipped > 4 * 100);
      }
      // an RDATE given in utc beside a zoned rule is placed at its instant: such a series' backlog stays uncounted
      const away = defineSeries({ uid: 'x', base: daily, rdates: [utcValue('2026-03-14T15:00:00Z')] });
      const whole = await transcript(engine, { series: away }, nine(3, 1), [nine(3, 1), nine(4, 30)]);
      const backwards = await transcript(engine, { series: away, limits: { maxOccurrences: 20 } }, nine(3, 1), [nine(3, 1), nine(4, 30)]);
      // the same occurrences fire, and the schedules stand where they stood
      assert.deepEqual(backwards.answers.map((answer) => answer.fired), whole.answers.map((answer) => answer.fired));
      assert.deepEqual(backwards.records.map(([id, state, counts, last, next]) => [id, state, counts.fired, counts.uncounted, last, next]),
        whole.records.map(([id, state, counts, last, next]) => [id, state, counts.fired, 1, last, next]));
      assert.ok(backwards.answers[1].skipped < whole.answers[1].skipped);
    });
  });
}
