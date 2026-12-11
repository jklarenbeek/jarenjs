//@ts-check
/**
 * @file The occurrences a tick passes before the span it reads a long
 * backlog backwards over, counted without reading them (JOBS-FORMAT §11,
 * A backlog of any length), against reading them: for each series and
 * span, the count equals the occurrences the calendar expands over the
 * span and binds as a schedule's search binds them. BY parts at every
 * frequency and of every kind, spans longer than a rule's repeat, a
 * series' RDATEs, EXDATEs and overrides (THISANDFUTURE ranges too),
 * COUNT and UNTIL, sub-daily rules across both of Amsterdam's 2026
 * transitions under each policy, the day Pacific/Apia skipped, `reject`
 * where it binds every slot and where it does not, and the shapes left
 * uncounted.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  compileRecurrence, compileVtimezone, defineSeries, expandSeries, bindFloating, dateValue, floatingValue, utcValue, zonedValue,
} from '@jarenjs/core/calendar';
import { createIntlZoneProvider } from '@jarenjs/locales/intl-zones';
import { occurrencesIn } from '../../packages/db/src/schedule-backlog.js';

const DAY = 86400000;
const ZONE = 'Europe/Amsterdam';
const provider = createIntlZoneProvider({ revision: 'host ICU' });
const T = (/** @type {number[]} */ ...parts) => Date.UTC(parts[0], parts[1] - 1, parts[2], parts[3] ?? 0, parts[4] ?? 0);
const iso = (/** @type {number} */ wall) => new Date(wall).toISOString();

/**
 * A start value of a kind at a wall clock (a utc value's instant).
 * @param {string} kind @param {number} wall @param {string} zone
 */
function valueAt(kind, wall, zone) {
  const text = iso(wall);
  if (kind === 'utc') return utcValue(`${text.slice(0, 19)}Z`);
  if (kind === 'date') return dateValue(text.slice(0, 10));
  if (kind === 'floating') return floatingValue(text.slice(0, 10), text.slice(11, 19));
  return zonedValue(text.slice(0, 10), text.slice(11, 19), zone);
}

/**
 * @typedef {{ kind: string, start: number, rrule: string | null, policy: string, zone?: string, until?: number,
 *   rdates?: number[], periods?: number[], exdates?: number[], overrides?: { id: number, status: string, to?: number, range?: true }[],
 *   limits?: Record<string, number> }} Spec
 */

/**
 * A schedule definition as the schedule reads one, from a spec whose
 * wall clocks are epoch milliseconds.
 * @param {Spec} spec @param {string} [policy]
 */
function definitionOf(spec, policy = spec.policy) {
  const { kind } = spec;
  const zone = spec.zone ?? ZONE;
  const value = (/** @type {number} */ wall) => valueAt(kind, wall, zone);
  const idOf = (/** @type {number} */ wall) => (kind === 'date' ? iso(wall).slice(0, 10) : kind === 'utc' ? `${iso(wall).slice(0, 19)}Z` : iso(wall).slice(0, 19));
  const until = spec.until === undefined ? ''
    : `;UNTIL=${iso(spec.until).replace(/[-:]/g, '').slice(0, kind === 'date' ? 8 : 15)}${kind === 'utc' || kind === 'zoned' ? 'Z' : ''}`;
  const base = spec.rrule === null ? null : compileRecurrence({ dtstart: value(spec.start), rrule: `${spec.rrule}${until}`,
    ...(kind === 'zoned' || kind === 'utc' ? { policy } : {}) });
  const series = defineSeries({ uid: 's', base,
    rdates: (spec.rdates ?? []).map((wall, i) => (spec.periods?.includes(i) ? { start: value(wall), end: value(wall + DAY) } : value(wall))),
    exdates: (spec.exdates ?? []).map(value),
    overrides: (spec.overrides ?? []).map((override) => ({ recurrenceId: idOf(override.id), status: override.status,
      ...(override.to === undefined ? {} : { start: value(override.to) }), ...(override.range ? { range: 'THISANDFUTURE' } : {}) })) });
  return { series, seriesKind: kind, zone: kind === 'utc' ? null : zone, policy, limits: spec.limits ?? null };
}

const GENEROUS = { maxOccurrences: 5000000, maxWork: 50000000, maxProviderCalls: 50000000, maxHorizonDays: 1000000 };

/**
 * The occurrences binding into `[low, high)`, read: the calendar's
 * expansion over the span and three days either side, each bound as a
 * schedule's search binds it. Under `reject` the series is read under
 * `rfc5545`, and `refused` counts those in the span `reject` binds to no
 * instant.
 * @param {Spec} spec @param {number} low @param {number} high @param {any} [zones]
 */
function read(spec, low, high, zones = provider) {
  const { kind } = spec;
  const definition = definitionOf(spec, spec.policy === 'reject' ? 'rfc5545' : spec.policy);
  const pad = 3 * DAY;
  const horizon = kind === 'utc' || kind === 'zoned' ? [low - pad, high + pad]
    : [valueAt(kind, low - pad, ''), valueAt(kind, high + pad, '')];
  const answer = expandSeries(definition.series, { horizon, zoneProvider: zones, limits: GENEROUS });
  assert.equal(answer.complete, true);
  let count = 0;
  let refused = 0;
  for (const occurrence of /** @type {any[]} */ (answer.occurrences)) {
    /** @type {any} */
    let bound = null;
    if (kind !== 'utc' && kind !== 'zoned') bound = bindFloating(occurrence.start, { zone: definition.zone, provider: zones, policy: definition.policy });
    const at = bound === null ? occurrence.instants.start : bound.kind === 'instant' ? bound.instant : bound.start;
    if (at < low || at >= high) continue;
    count++;
    if (spec.policy !== 'reject' || kind === 'utc') continue;
    if (kind === 'zoned') refused += occurrence.resolution.kind === 'exists' ? 0 : 1;
    else {
      try { bindFloating(occurrence.start, { zone: definition.zone, provider: zones, policy: 'reject' }); }
      catch { refused++; }
    }
  }
  return { count, refused };
}

/**
 * Count, and compare with the read: equal, never null where `reject`
 * plays no part, null where `reject` refuses a slot in the span.
 * @param {Spec} spec @param {number} low @param {number} high @param {any} [zones]
 * @returns {number | null} the count
 */
function same(spec, low, high, zones = provider) {
  const counted = occurrencesIn(definitionOf(spec), zones, low, high);
  const wanted = read(spec, low, high, zones);
  const label = `${spec.kind} ${spec.rrule} ${spec.policy} [${iso(low)}, ${iso(high)})`;
  if (wanted.refused > 0) assert.equal(counted, null, `${label}: a refused slot is in the span`);
  else if (spec.policy === 'reject' && counted === null) return null;
  else assert.equal(counted, wanted.count, label);
  return counted;
}

const KINDS = ['utc', 'zoned', 'floating', 'date'];
/** Spans around both of Amsterdam's 2026 transitions: across them, ending in the gap and in the fold. */
const SUB_SPANS = [
  [T(2026, 3, 27, 5, 13), T(2026, 3, 30, 22, 1)], [T(2026, 3, 28, 23), T(2026, 3, 29, 1, 30)],
  [T(2026, 10, 24, 7), T(2026, 10, 26, 3, 7) + 1], [T(2026, 10, 25, 0, 15), T(2026, 10, 25, 1)],
];
const DAY_SPANS = [[T(2026, 3, 2, 7, 59), T(2026, 11, 30, 23)], [T(2026, 3, 28), T(2026, 4, 5)], [T(2026, 10, 20), T(2027, 9, 1, 11)]];

describe('the occurrences a backlog passes, counted against reading them', () => {
  it('BY parts at every frequency and of every kind, across both transitions, under rfc5545 and later', () => {
    const rules = [
      ['FREQ=HOURLY;BYMINUTE=0,30', true], ['FREQ=HOURLY;BYHOUR=0,1,2,3,4,5,6,7,8,9,10,11,12,13,14,15,16,17,18,19,20', true],
      ['FREQ=MINUTELY;INTERVAL=7', true], ['FREQ=MINUTELY;INTERVAL=7;BYHOUR=1,2,3,9', true], ['FREQ=SECONDLY;BYSECOND=0,30;BYMINUTE=0,1', true],
      ['FREQ=HOURLY;INTERVAL=5;BYDAY=SA,SU', true], ['FREQ=MINUTELY;INTERVAL=13;BYMONTHDAY=1,15,29,28', true], ['FREQ=HOURLY;BYSETPOS=2;BYMINUTE=0,20,40', true],
      ['FREQ=DAILY;BYDAY=MO,WE,FR', false], ['FREQ=DAILY;INTERVAL=3;BYMONTH=1,3,7,10', false], ['FREQ=WEEKLY;INTERVAL=2;BYDAY=TU,TH,SU', false],
      ['FREQ=MONTHLY;BYDAY=-1FR', false], ['FREQ=MONTHLY;BYMONTHDAY=31', false], ['FREQ=MONTHLY;BYDAY=MO,TU,WE,TH,FR;BYSETPOS=-1', false],
      ['FREQ=MONTHLY', false], ['FREQ=YEARLY;BYWEEKNO=1,52,53;BYDAY=MO,SU', false], ['FREQ=YEARLY;BYYEARDAY=1,100,-1', false],
      ['FREQ=YEARLY;BYDAY=20MO,-1SU', false], ['FREQ=YEARLY;INTERVAL=3;BYMONTH=3,10;BYDAY=-1SU', false],
    ];
    for (const [rrule, sub] of /** @type {[string, boolean][]} */ (rules)) {
      for (const kind of KINDS) {
        if (kind === 'date' && sub) continue;
        for (const policy of kind === 'utc' ? ['rfc5545'] : ['rfc5545', 'later']) {
          const start = kind === 'date' ? T(2025, 12, 28) : T(2026, 2, 27, 2, 30);
          for (const [low, high] of sub ? SUB_SPANS : DAY_SPANS) assert.notEqual(same({ kind, start, rrule, policy }, low, high), null);
        }
      }
    }
    // a time of day in the gap and in the fold, every day
    for (const policy of ['rfc5545', 'later']) {
      for (const kind of ['zoned', 'floating']) {
        for (const rrule of ['FREQ=DAILY;BYHOUR=2,9,21', 'FREQ=DAILY;BYHOUR=2;BYMINUTE=30', 'FREQ=HOURLY;BYHOUR=2,3;BYMINUTE=0,30']) {
          for (const [low, high] of [...SUB_SPANS, ...DAY_SPANS]) same({ kind, start: T(2026, 2, 27, 2, 30), rrule, policy }, low, high);
        }
      }
    }
  });

  it('a span longer than a rule\'s repeat counts the repeat once and multiplies it', () => {
    const cases = /** @type {[string, number, number, number][]} */ ([
      // 400 years and more of a calendar rule
      ['FREQ=MONTHLY;BYDAY=-1FR', T(1700, 1, 3), T(1702, 5, 1, 12), T(2321, 2, 1)],
      ['FREQ=YEARLY;INTERVAL=3;BYMONTH=2;BYMONTHDAY=29', T(1601, 2, 1), T(1650, 1, 1), T(2913, 1, 1)],
      // whole weeks, whole days, the rule's own step
      ['FREQ=DAILY;BYDAY=MO,WE,FR', T(1996, 1, 2, 9), T(1997, 3, 3), T(2026, 6, 1, 9)],
      ['FREQ=MINUTELY;INTERVAL=11;BYHOUR=9,17', T(2026, 1, 1, 9), T(2026, 1, 3), T(2026, 4, 2, 17, 30)],
      ['FREQ=SECONDLY;INTERVAL=17', T(2026, 1, 1), T(2026, 1, 1, 3), T(2026, 3, 1, 7)],
      // more slots in one repeat than one expansion builds at a time
      ['FREQ=SECONDLY;BYHOUR=9,10,11', T(2026, 1, 1), T(2026, 1, 2, 10, 30), T(2026, 1, 5, 9, 15)],
    ]);
    for (const [rrule, start, low, high] of cases) {
      assert.ok(same({ kind: 'utc', start, rrule, policy: 'rfc5545' }, low, high) > 0, rrule);
      assert.ok(same({ kind: 'floating', start, rrule, policy: 'rfc5545', zone: 'UTC' }, low, high) > 0, rrule);
    }
  });

  it('a series\' RDATEs, EXDATEs and overrides, each placed as the series places it', () => {
    for (const kind of KINDS) {
      for (const policy of kind === 'utc' ? ['rfc5545'] : ['rfc5545', 'later']) {
        const at = (/** @type {number} */ month, /** @type {number} */ day, hour = 9) => (kind === 'date' ? T(2026, month, day) : T(2026, month, day, hour));
        const rrule = 'FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR';
        const start = at(1, 5);
        const low = T(2026, 3, 2);
        const high = T(2026, 6, 1);
        /** @type {Spec} */
        const spec = { kind, start, rrule, policy,
          // one off the rule in the span, one on a slot (a period), one far before it
          rdates: [at(3, 7), at(3, 9), at(1, 10)],
          periods: [1],
          // a slot in the span, one before it, a wall clock that is no slot
          exdates: [at(3, 10), at(1, 6), at(3, 8, 11)],
          overrides: [
            { id: at(3, 11), status: 'moved', to: at(7, 1) }, // out of the span
            { id: at(1, 7), status: 'moved', to: at(4, 4) }, // into it, from far before
            { id: at(3, 12), status: 'cancelled' },
            { id: at(3, 10), status: 'moved', to: at(4, 5) }, // its slot is excluded
            { id: at(3, 14), status: 'moved', to: at(4, 6) }, // its slot is no slot: a Saturday
            { id: at(3, 7), status: 'moved', to: at(4, 7) }, // an RDATE's slot
          ] };
        const counted = same(spec, low, high);
        assert.notEqual(counted, null);
        // the rule's own count, and a Saturday's RDATE (moved within the span) in, an EXDATE out, an override moved out
        // and one moved in, a cancelled one out; the rest change nothing
        const plain = /** @type {number} */ (same({ kind, start, rrule, policy }, low, high));
        assert.equal(counted, plain + 1 - 1 - 1 + 1 - 1);
        // THISANDFUTURE: a moved range, a cancelled one, an RDATE under each, an override under the cancelled one
        for (const second of /** @type {const} */ (['cancelled', 'moved'])) {
          /** @type {Spec} */
          // the RDATE on 2 June lies past the span, and the moved range brings it two days earlier, into it
          const ranged = { ...spec, rdates: [...(spec.rdates ?? []), at(4, 18), at(5, 16), at(6, 2)],
            overrides: [{ id: at(4, 1), status: 'moved', to: at(4, 3, 7), range: true },
              { id: at(5, 4), status: second, ...(second === 'moved' ? { to: at(5, 2) } : {}), range: true },
              // a range whose own slot the series does not make moves nothing
              { id: at(4, 25), status: 'cancelled', range: true },
              { id: at(5, 13), status: 'moved', to: at(5, 9) }, { id: at(5, 27), status: 'cancelled' }] };
          assert.notEqual(same(ranged, low, high), null);
        }
      }
    }
    // a series of RDATEs alone
    assert.equal(same({ kind: 'zoned', start: 0, rrule: null, policy: 'rfc5545', rdates: [T(2026, 3, 29, 2, 30), T(2026, 3, 30, 2)] },
      T(2026, 3, 29), T(2026, 3, 30, 1)), 2);
  });

  it('COUNT, UNTIL (a zoned one at its instant), a DTSTART off its BY parts, and a span before DTSTART', () => {
    for (const kind of KINDS) {
      for (const policy of kind === 'utc' ? ['rfc5545'] : ['rfc5545', 'later']) {
        const start = kind === 'date' ? T(2026, 1, 4) : T(2026, 3, 1, 2, 30);
        for (const [rrule, until] of /** @type {[string, number | undefined][]} */ ([
          ['FREQ=DAILY;BYDAY=MO,TH', T(2026, 6, 1, 0, 30)], ['FREQ=WEEKLY;BYDAY=SU,MO', T(2026, 10, 26)],
          ['FREQ=DAILY;COUNT=40;BYDAY=TU,SU', undefined], ['FREQ=MONTHLY;COUNT=9;BYDAY=-1SU', undefined],
          ...(kind === 'date' ? [] : /** @type {[string, number | undefined][]} */ ([['FREQ=HOURLY;BYHOUR=2,3', T(2026, 3, 29, 1, 30)],
            ['FREQ=MINUTELY;INTERVAL=20;COUNT=4000', undefined]])),
        ])) {
          for (const [low, high] of [[T(2025, 1, 1), T(2025, 2, 1)], [T(2026, 2, 1), T(2026, 3, 1)], [T(2026, 2, 25), T(2026, 12, 1)],
            [T(2026, 3, 28, 23), T(2026, 3, 29, 3)], [T(2026, 4, 2, 0, 1), T(2026, 8, 30)]]) {
            assert.notEqual(same({ kind, start, rrule, policy, ...(until === undefined ? {} : { until }) }, low, high), null);
          }
        }
      }
    }
  });

  it('the day Pacific/Apia skipped binds its slots where the next day\'s bind', () => {
    for (const policy of ['rfc5545', 'later']) {
      for (const rrule of ['FREQ=DAILY;BYHOUR=9,21', 'FREQ=HOURLY;INTERVAL=5', 'FREQ=DAILY;BYDAY=FR,SA']) {
        for (const kind of ['zoned', 'floating']) {
          for (const [low, high] of [[T(2011, 12, 25), T(2012, 1, 5)], [T(2011, 12, 29, 19), T(2011, 12, 30, 20)]])
            assert.notEqual(same({ kind, zone: 'Pacific/Apia', start: T(2011, 12, 20, 9), rrule, policy }, low, high), null);
        }
      }
    }
  });

  it('reject counts where no slot near the span falls in a gap or fold, and nothing where one does', () => {
    const start = T(2026, 2, 27, 2, 30);
    for (const kind of ['zoned', 'floating']) {
      // 09:00 never falls in a gap or fold: counted as rfc5545 counts it
      for (const [low, high] of [...SUB_SPANS, ...DAY_SPANS])
        assert.notEqual(same({ kind, start, rrule: 'FREQ=DAILY;BYHOUR=9;BYMINUTE=0', policy: 'reject' }, low, high), null);
      // 02:30 on 29 March is in the gap: a span holding it is not counted, nor one ending just before it
      assert.equal(same({ kind, start, rrule: 'FREQ=DAILY', policy: 'reject' }, T(2026, 3, 20), T(2026, 4, 2)), null);
      assert.equal(same({ kind, start, rrule: 'FREQ=DAILY', policy: 'reject' }, T(2026, 3, 20), T(2026, 3, 29, 0, 59)), null);
      assert.equal(same({ kind, start, rrule: 'FREQ=MINUTELY;INTERVAL=7', policy: 'reject' }, T(2026, 10, 24), T(2026, 10, 26)), null);
      // a series' own slot in the gap: an RDATE, an override's start; one moved out of the gap is counted
      const spec = { kind, start: T(2026, 2, 27, 9), rrule: 'FREQ=DAILY', policy: 'reject' };
      assert.equal(same({ ...spec, rdates: [T(2026, 3, 29, 2, 15)] }, T(2026, 3, 20), T(2026, 4, 2)), null);
      assert.equal(same({ ...spec, overrides: [{ id: T(2026, 3, 30, 9), status: 'moved', to: T(2026, 3, 29, 2, 15) }] },
        T(2026, 3, 20), T(2026, 4, 2)), null);
      assert.ok(/** @type {number} */ (same({ ...spec, overrides: [{ id: T(2026, 3, 30, 9), status: 'moved', to: T(2026, 3, 29, 3, 15) }],
        exdates: [T(2026, 3, 31, 9)] }, T(2026, 3, 20), T(2026, 4, 2))) > 0);
    }
    // a zoned UNTIL beside the series' own list: each slot the list names is the rule's while it binds by the UNTIL
    for (const until of [T(2026, 3, 31, 7), T(2026, 3, 31, 7) - 1]) {
      assert.ok(/** @type {number} */ (same({ kind: 'zoned', start: T(2026, 2, 27, 9), rrule: 'FREQ=DAILY', policy: 'reject', until,
        exdates: [T(2026, 3, 25, 9), T(2026, 3, 31, 9)], overrides: [{ id: T(2026, 3, 30, 9), status: 'cancelled' },
          // a slot past the UNTIL is no slot of the series: its override moves nothing into the span
          { id: T(2026, 4, 1, 9), status: 'moved', to: T(2026, 3, 26, 12) }] },
      T(2026, 3, 20), T(2026, 4, 2))) > 0);
    }
    // a date series binds a day to its first instant: `reject` refuses a day only where a fold takes its clock back across
    // midnight, as this zone's November change does, from 00:30 to 23:30 the day before
    const zones = compileVtimezone({ tzid: 'Test/Midnight', observances: [
      { type: 'daylight', start: '2020-03-08T02:00:00', offsetFrom: '-05:00', offsetTo: '-04:00', rrule: 'FREQ=YEARLY;BYMONTH=3;BYDAY=2SU' },
      { type: 'standard', start: '2020-11-01T00:30:00', offsetFrom: '-04:00', offsetTo: '-05:00', rrule: 'FREQ=YEARLY;BYMONTH=11;BYDAY=1SU' },
    ] }, { horizon: [T(2021, 1, 1), T(2030, 1, 1)] });
    const dated = (/** @type {string} */ rrule, /** @type {string} */ policy) => ({ kind: 'date', zone: 'Test/Midnight', start: T(2026, 1, 1), rrule, policy });
    for (const policy of ['rfc5545', 'later', 'reject']) {
      for (const [low, high] of [[T(2026, 4, 1), T(2026, 10, 25)], [T(2026, 10, 20), T(2026, 11, 20)], [T(2026, 10, 31, 5), T(2026, 11, 2, 4)]]) {
        const counted = same(dated('FREQ=WEEKLY;BYDAY=MO,WE', policy), low, high, zones);
        assert.notEqual(counted, null);
        const daily = same(dated('FREQ=DAILY', policy), low, high, zones);
        assert.equal(daily === null, policy === 'reject' && low > T(2026, 5, 1));
      }
    }
  });

  it('leaves uncounted a provider without its list of changes, a slot in another zone, a zoned UNTIL beside a moved range, '
    + 'and a repeat costing more than maxWork', () => {
    const { offsetChanges: _listed, ...unlisted } = provider;
    const low = T(2026, 3, 20);
    const high = T(2026, 4, 20);
    assert.equal(occurrencesIn(definitionOf({ kind: 'floating', start: T(2026, 3, 1, 9), rrule: 'FREQ=DAILY;BYDAY=MO', policy: 'rfc5545' }),
      unlisted, low, high), null);
    assert.equal(occurrencesIn(definitionOf({ kind: 'date', start: T(2026, 3, 1), rrule: 'FREQ=DAILY;BYDAY=MO', policy: 'reject' }),
      unlisted, low, high), null);
    // without `reject`, a date series binds by its days' first instants alone: Monday 20 April starts at 22:00Z the day before
    assert.equal(occurrencesIn(definitionOf({ kind: 'date', start: T(2026, 3, 1), rrule: 'FREQ=DAILY;BYDAY=MO', policy: 'later' }),
      unlisted, low, high), 5);
    const zoned = defineSeries({ uid: 's', base: compileRecurrence({ dtstart: zonedValue('2026-03-01', '09:00', ZONE), rrule: 'FREQ=DAILY;BYDAY=MO' }),
      rdates: [utcValue('2026-03-25T12:00:00Z')] });
    assert.equal(occurrencesIn({ series: zoned, seriesKind: 'zoned', zone: ZONE, policy: 'rfc5545', limits: null }, provider, low, high), null);
    const excluded = defineSeries({ uid: 's', base: compileRecurrence({ dtstart: zonedValue('2026-03-01', '09:00', ZONE), rrule: 'FREQ=DAILY' }),
      exdates: [zonedValue('2026-03-25', '09:00', 'Europe/London')] });
    assert.equal(occurrencesIn({ series: excluded, seriesKind: 'zoned', zone: ZONE, policy: 'rfc5545', limits: null }, provider, low, high), null);
    /** @type {Spec} */
    const until = { kind: 'zoned', start: T(2026, 3, 2, 9), rrule: 'FREQ=DAILY;BYDAY=MO,TU', policy: 'rfc5545', until: T(2026, 6, 1) };
    assert.notEqual(same({ ...until, overrides: [{ id: T(2026, 3, 30, 9), status: 'cancelled', range: true }] }, low, high), null);
    assert.equal(occurrencesIn(definitionOf({ ...until, overrides: [{ id: T(2026, 3, 30, 9), status: 'moved', to: T(2026, 3, 31, 9), range: true }] }),
      provider, low, high), null);
    // a month of seconds is a million slots: more than the default maxWork reads, and as many as a raised one does
    /** @type {Spec} */
    const seconds = { kind: 'utc', start: T(2026, 1, 1), rrule: 'FREQ=SECONDLY;BYMONTHDAY=1,2,3,4,5,6,7,8,9,10,11,12,13', policy: 'rfc5545' };
    assert.equal(occurrencesIn(definitionOf(seconds), null, T(2026, 1, 20), T(2026, 3, 2)), null);
    assert.equal(occurrencesIn(definitionOf({ ...seconds, limits: { maxWork: 5000000 } }), null, T(2026, 1, 20), T(2026, 3, 2)), 14 * 86400);
  });
});
