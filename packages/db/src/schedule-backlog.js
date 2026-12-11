//@ts-check
/**
 * @file How many occurrences of a recurring schedule bind into a span of
 * instants, counted without reading them: the occurrences a tick passes
 * before the span it reads a long backlog backwards over (JOBS-FORMAT
 * §11, A backlog of any length). The base rule's slots are counted on the
 * wall clock: the calendar itself expands one repeat of the rule (the
 * span its INTERVAL and BY parts repeat over: a step, a day, a week, or
 * the 400 years over which the Gregorian calendar and its weekdays
 * repeat), and the count multiplies it, so no RRULE part is read here.
 * A zone's offset changes cut the wall clock into pieces, each bound
 * under one offset; a series' RDATEs, EXDATEs and overrides are a finite
 * list, each placed on its own.
 * @module
 */
import {
  compileRecurrence, expandRecurrence, bindFloating, dateValue, floatingValue, RECURRENCE_LIMITS,
} from '@jarenjs/core/calendar';

const SECOND = 1000;
const MINUTE = 60000;
const DAY = 86400000;
/** The days of 400 Gregorian years, a whole number of weeks: the calendar repeats over them. */
const CYCLE_DAYS = 146097;
/** The milliseconds of one INTERVAL of a frequency whose periods are all one length. */
const UNITS = Object.freeze({ SECONDLY: SECOND, MINUTELY: MINUTE, HOURLY: 3600000, DAILY: DAY, WEEKLY: 7 * DAY });
/** The slots one expansion of a repeat builds at most, so the occurrences it builds stay few at a time. */
const CHUNK = 10000;
/** The wall clock either side of a span that its occurrences' slots lie within: no offset or gap reaches a day. */
const REACH = 4 * DAY;

/**
 * A recurrence id's wall clock as epoch milliseconds of that wall clock
 * read as UTC: the slot the rule placed the occurrence in, whatever
 * instant it bound to.
 * @param {string} id @param {string} kind
 */
export const wallOfId = (id, kind) => Date.parse(kind === 'date' ? `${id}T00:00:00Z` : kind === 'utc' ? id : `${id}Z`);

/**
 * A start value's wall clock, as {@link wallOfId} reads one (a utc
 * value's instant).
 * @param {any} value
 */
const wallOfValue = (value) => Date.parse(value.kind === 'utc' ? value.instant
  : value.kind === 'date' ? `${value.date}T00:00:00Z` : `${value.date}T${value.time}Z`);

/** @param {number} wall */
const ceilSecond = (wall) => Math.ceil(wall / SECOND) * SECOND;

/**
 * The floating value of a whole-second wall clock.
 * @param {number} wall
 */
function floatingAt(wall) {
  const text = new Date(wall).toISOString();
  return floatingValue(text.slice(0, 10), text.slice(11, 19));
}

/** @param {number} a @param {number} b @returns {number} */
const gcd = (a, b) => (b === 0 ? a : gcd(b, a % b));
/** @param {number} a @param {number} b */
const lcm = (a, b) => (a / gcd(a, b)) * b;

/**
 * The wall clock a rule's slots repeat over past its DTSTART: shifted by
 * it, every period of the rule lands on a period whose BY parts keep the
 * same slots. A rule without BY parts repeats with its step; a part that
 * reads the time of day with whole days; BYDAY of a SECONDLY to DAILY
 * rule with whole weeks; a part that reads the month or the year, and
 * every MONTHLY and YEARLY rule, with 400 years. A repeat too long to
 * be a safe integer is longer than any span asked of it.
 * @param {any} rule - the rule's JSON, COUNT and UNTIL aside
 * @returns {number}
 */
function repeatOf(rule) {
  const interval = rule.INTERVAL ?? 1;
  const cycle = CYCLE_DAYS * DAY;
  if (rule.FREQ === 'MONTHLY') return (lcm(interval, 4800) / 4800) * cycle;
  if (rule.FREQ === 'YEARLY') return (lcm(interval, 400) / 400) * cycle;
  const step = UNITS[/** @type {keyof typeof UNITS} */ (rule.FREQ)] * interval;
  const days = rule.BYMONTH !== undefined || rule.BYMONTHDAY !== undefined || rule.BYYEARDAY !== undefined ? CYCLE_DAYS
    : rule.BYDAY !== undefined ? 7
      : rule.BYHOUR !== undefined || rule.BYMINUTE !== undefined || rule.BYSECOND !== undefined ? 1 : 0;
  return days === 0 ? step : lcm(step, days * DAY);
}

/**
 * How many of an ascending list are below a value.
 * @param {number[]} sorted @param {number} value
 */
function below(sorted, value) {
  let low = 0;
  let high = sorted.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (sorted[middle] < value) low = middle + 1;
    else high = middle;
  }
  return low;
}

/**
 * The slots a zone-less rule makes in the wall clock `[from, to)`, as
 * distances from `from`, in order: the calendar's own expansion, a chunk
 * of slots at a time, charged to `budget.work`. null when the work runs
 * out first.
 * @param {any} rule - a compiled floating recurrence
 * @param {number} from @param {number} to - whole seconds
 * @param {{ work: number }} budget
 * @returns {number[] | null}
 */
function wallsIn(rule, from, to, budget) {
  /** @type {number[]} */
  const walls = [];
  let at = from;
  /** @type {any} */
  let answer;
  // a chunk the limit cut holds another slot past its last before `to`: the next chunk starts short of `to`
  do {
    answer = expandRecurrence(rule, { horizon: [floatingAt(at), floatingAt(to)],
      limits: { maxOccurrences: CHUNK, maxWork: budget.work, maxHorizonDays: Math.ceil((to - at) / DAY) } });
    budget.work -= answer.counts.work;
    for (const occurrence of answer.occurrences) walls.push(wallOfId(occurrence.recurrenceId, 'floating') - from);
    at = from + walls[walls.length - 1] + SECOND;
  } while (answer.limit === 'maxOccurrences');
  return answer.complete ? walls : null;
}

/**
 * The base rule's slots as a count over wall clocks: `count(a, b)` is how
 * many it makes in `[a, b)`, for `low <= a <= b <= high`: DTSTART (a slot
 * whatever its BY parts say), then the rule's slots after it, COUNT and a
 * wall-clock UNTIL applied (a zoned UNTIL names an instant: the caller's).
 * The slots are expanded over one repeat of the rule ({@link repeatOf}),
 * or the span asked when that is shorter, and the repeat multiplied; a
 * rule with COUNT is counted from its DTSTART, whose slots COUNT counts.
 * null when that expansion costs more than `budget.work`.
 * @param {any} base - the series' compiled recurrence
 * @param {string} kind
 * @param {number} low @param {number} high - whole seconds
 * @param {{ work: number }} budget
 * @returns {((a: number, b: number) => number) | null}
 */
function slotCounter(base, kind, low, high, budget) {
  const { COUNT: count, UNTIL: until, ...free } = base.rrule;
  const start = wallOfValue(base.dtstart);
  const last = until === undefined || kind === 'zoned' ? Infinity : wallOfValue(until);
  const anchor = count === undefined ? Math.max(start + SECOND, low) : start + SECOND;
  const repeat = repeatOf(free);
  const width = Math.min(repeat, high - anchor);
  const table = width > 0 ? wallsIn(compileRecurrence({ dtstart: floatingAt(start), rrule: free }), anchor, anchor + width, budget) : [];
  if (table === null) return null;
  /** The slots before a wall clock: from DTSTART, or past `low` alike for every wall clock asked. @param {number} wall */
  const before = (wall) => {
    const capped = Math.min(ceilSecond(wall), last + SECOND);
    let made = start < capped ? 1 : 0;
    if (capped > anchor) {
      const turns = Math.floor((capped - anchor) / repeat);
      made += turns * table.length + below(table, capped - anchor - turns * repeat);
    }
    return count === undefined ? made : Math.min(count, made);
  };
  return (a, b) => (b > a ? before(b) - before(a) : 0);
}

/**
 * The wall clocks whose slots bind into `[low, high)` in a zone, as
 * intervals, and the wall clocks of its gaps and folds: one piece per
 * offset the zone keeps, cut where the policy moves from one offset to
 * the next. A gap's slots bind with the offset before it (both binding
 * policies move them forward), so the earlier piece runs to the gap's
 * end; a fold's bind with the earlier offset under `rfc5545` (and as
 * `reject` would, had it bound them) and with the later one under
 * `later`. The provider's list of changes names them (`offsetChanges`).
 * @param {any} provider @param {string} zone @param {string} policy
 * @param {readonly { at: number, before: number, after: number }[]} changes - from a day before `low`
 * @param {number} low @param {number} high
 * @param {number} end - where the rule's own slots stop binding: `high`, or past a zoned UNTIL
 */
function zonePieces(provider, zone, policy, changes, low, high, end) {
  let offset = (changes.length === 0 ? provider.toParts(low, zone).offset : changes[0].before) * MINUTE;
  let from = -Infinity;
  /** @type {{ from: number, to: number, offset: number }[]} */
  const pieces = [];
  /** @type {[number, number][]} */
  const unsure = [];
  for (const change of changes) {
    const before = change.before * MINUTE;
    const after = change.after * MINUTE;
    const to = change.at + (policy === 'later' ? after : Math.max(before, after));
    pieces.push({ from, to, offset });
    unsure.push([change.at + Math.min(before, after), change.at + Math.max(before, after)]);
    from = to;
    offset = after;
  }
  pieces.push({ from, to: Infinity, offset });
  /** @param {number} to - the instant the span ends at @returns {[number, number][]} */
  const binding = (to) => pieces.map((piece) => [Math.max(piece.from, low + piece.offset), Math.min(piece.to, to + piece.offset)]);
  return { intervals: binding(high), bound: binding(end), unsure };
}

/**
 * The days of a date series whose slots bind into `[low, high)`: a day
 * binds to its first instant in the zone, never before the day ahead of
 * it does. Under `reject`, the days around a fold that takes the clock
 * back across midnight are unsure: such a day starts twice, and the day
 * before it ends twice, and `reject` binds neither.
 * @param {any} provider @param {string} zone @param {string} policy
 * @param {readonly { at: number, before: number, after: number }[] | null} changes - under `reject`
 * @param {number} low @param {number} high
 */
function datePieces(provider, zone, policy, changes, low, high) {
  // where a day starts is the same under every policy but at such a fold, which `reject` leaves unsure
  const options = { zone, provider, policy: policy === 'reject' ? 'rfc5545' : policy };
  /** The first day that starts at or after an instant, as its wall clock: the day it reads, or the next. @param {number} at */
  const first = (at) => {
    const parts = provider.toParts(at, zone);
    const day = Date.UTC(parts.year, parts.month - 1, parts.day);
    return /** @type {any} */ (bindFloating(dateValue(new Date(day).toISOString().slice(0, 10)), options)).start < at ? day + DAY : day;
  };
  /** @type {[number, number][]} */
  const unsure = [];
  for (const change of changes ?? []) {
    // the first midnight past the clock the fold returns to: a day starts twice where the fold holds it
    const midnight = Math.floor((change.at + change.after * MINUTE) / DAY) * DAY + DAY;
    if (midnight < change.at + change.before * MINUTE) unsure.push([midnight - DAY, midnight + DAY]);
  }
  /** @type {[number, number][]} */
  const intervals = [[first(low), first(high)]];
  return { intervals, bound: intervals, unsure };
}

/**
 * How many occurrences of a schedule's series bind to an instant in
 * `[low, high)`, as the schedule's own search binds them, counted without
 * reading them; null where they are not counted so. The base rule's slots
 * are counted by {@link slotCounter} over the wall clocks that bind into
 * the span (a utc series' own instants; a date series' days; a zoned or
 * floating series' wall clock piece by piece around the zone's offset
 * changes, its provider's `offsetChanges`), each under a THISANDFUTURE
 * range moved by its distance or left out when it is cancelled; then
 * each slot an RDATE, EXDATE or override names is taken out of that count
 * and placed as the series places it: an EXDATE removes it, an override
 * moves or cancels a slot the series makes, an RDATE adds one. Under
 * `reject`, a slot in a gap or fold near the span binds to no instant and
 * would stop a read there, so none may lie there. null for a zoned or
 * floating series whose provider lists no offset changes (and a date
 * series' under `reject`), a zoned series with an RDATE or EXDATE in
 * another zone or utc, a zoned UNTIL beside a moved range, a slot
 * `reject` would refuse, and a repeat whose expansion costs more than the
 * schedule's `maxWork`.
 * @param {any} definition - a resolvable schedule definition
 * @param {any} provider - the runtime's zone provider
 * @param {number} low - the first instant counted
 * @param {number} high - the instant past the last
 * @returns {number | null}
 */
export function occurrencesIn(definition, provider, low, high) {
  const { series, seriesKind: kind, zone, policy } = definition;
  const reject = policy === 'reject';
  const base = series.base;
  /** A value of the series' own kind and zone: what a slot's wall clock names. @param {any} value */
  const own = (value) => kind !== 'zoned' || (value.kind === 'zoned' && value.zone === zone);
  /** @type {Set<number>} */
  const rdates = new Set();
  for (const entry of series.rdates) {
    const start = entry.kind === undefined ? entry.start : entry;
    if (!own(start)) return null;
    rdates.add(wallOfValue(start));
  }
  /** @type {Set<number>} */
  const exdates = new Set();
  for (const entry of series.exdates) {
    if (!own(entry)) return null;
    exdates.add(wallOfValue(entry));
  }
  /** @type {Map<number, { id: number, cancelled: boolean, wall: number }>} */
  const overrides = new Map();
  /** @type {{ id: number, cancelled: boolean, wall: number }[]} */
  const ranges = [];
  for (const override of series.overrides) {
    const id = wallOfId(override.recurrenceId, kind);
    const read = { id, cancelled: override.status === 'cancelled', wall: override.status === 'moved' ? wallOfValue(override.start) : id };
    if (override.range === undefined) overrides.set(id, read);
    else ranges.push(read);
  }
  // a zoned UNTIL ends the rule at an instant: a moved range's slots bind at another one
  const untilAt = kind === 'zoned' && base?.rrule.UNTIL !== undefined ? wallOfValue(base.rrule.UNTIL) : undefined;
  if (untilAt !== undefined && ranges.some((range) => range.wall !== range.id)) return null;
  /** @type {readonly { at: number, before: number, after: number }[] | null} */
  let changes = null;
  if (kind === 'floating' || kind === 'zoned' || (kind === 'date' && reject)) {
    if (typeof provider.offsetChanges !== 'function') return null;
    changes = provider.offsetChanges(low - DAY, high + DAY, zone);
  }
  /** @type {[number, number][]} */
  const span = [[low, high]];
  // `bound`: where the rule's own slots bind, no later than a zoned UNTIL
  const { intervals, bound, unsure } = kind === 'utc' ? { intervals: span, bound: span, unsure: [] }
    : kind === 'date' ? datePieces(provider, zone, policy, changes, low, high)
      : zonePieces(provider, zone, policy, /** @type {any} */ (changes), low, high,
        untilAt === undefined ? high : Math.min(high, untilAt + 1));
  const shifts = ranges.map((range) => range.wall - range.id);
  const listed = [...new Set([...rdates, ...exdates, ...overrides.keys()])];
  const named = [...listed, ...ranges.map((range) => range.id)];
  const count = base === null ? () => 0 : slotCounter(base, kind,
    ceilSecond(Math.min(low - REACH - Math.max(0, ...shifts), ...named)),
    ceilSecond(Math.max(high + REACH - Math.min(0, ...shifts), ...named.map((wall) => wall + SECOND))),
    { work: definition.limits?.maxWork ?? RECURRENCE_LIMITS.maxWork });
  if (count === null) return null;
  /** Whether the base rule makes a slot: on its wall clock, and for a zoned UNTIL at its instant. @param {number} id */
  const inBase = (id) => count(id, id + SECOND) === 1 && (untilAt === undefined
    || /** @type {any} */ (bindFloating(floatingAt(id), { zone, provider, policy: reject ? 'rfc5545' : policy })).instant <= untilAt);
  // the ranges whose own slot the series makes, in order: each moves or cancels its slot and every later one
  const runs = [{ from: -Infinity, to: Infinity, by: 0, cancelled: false }];
  for (const range of ranges.filter((each) => rdates.has(each.id) || inBase(each.id)).sort((a, b) => a.id - b.id)) {
    runs[runs.length - 1].to = range.id;
    runs.push({ from: range.id, to: Infinity, by: range.wall - range.id, cancelled: range.cancelled });
  }
  /** @param {[number, number][]} list @param {number} wall */
  const within = (list, wall) => list.some(([from, to]) => wall >= from && wall < to);
  let total = 0;
  for (const run of runs) {
    if (run.cancelled) continue;
    /** @param {number} from @param {number} to */
    const slots = (from, to) => count(Math.max(from - run.by, run.from), Math.min(to - run.by, run.to));
    for (const [from, to] of bound) total += slots(from, to);
    if (reject && unsure.some(([from, to]) => slots(from, to) > 0)) return null;
  }
  // each slot the series' list names: out of the rule's count, and placed as the series places it
  for (const id of listed) {
    const made = inBase(id);
    const run = /** @type {typeof runs[number]} */ (runs.findLast((each) => each.from <= id));
    const counted = made && !run.cancelled && within(bound, id + run.by) ? 1 : 0;
    const override = overrides.get(id);
    // the start the slot takes: none for an EXDATE's; an override's own where the series makes its slot;
    // else the RDATE's, moved by its range
    let start = null;
    if (!exdates.has(id)) {
      if (override === undefined) start = run.cancelled ? null : id + run.by;
      else if ((made || rdates.has(id)) && !override.cancelled) start = override.wall;
    }
    if (start !== null && reject && within(unsure, start)) return null;
    total += (start !== null && within(intervals, start) ? 1 : 0) - counted;
  }
  return total;
}
