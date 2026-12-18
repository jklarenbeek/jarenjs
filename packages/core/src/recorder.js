//@ts-check
/**
 * Records what people do in an app as names from a fixed list: how often each
 * happened per day, and the latest steps in order. Nothing is kept or sent
 * until the person allows it, and neither message has a place for free text.
 * The host hands in where to keep it and how to send it.
 */

/** The results a step can have. */
export const RECORDER_RESULTS = Object.freeze(['started', 'finished', 'helped', 'stopped', 'failed']);

const STEPS = 50;
const SECONDS = 86400;
const ROWS = 200;
const COUNT = 10000;
const DAYS = 7;

/**
 * The most a message carries: steps, seconds between two steps, rows of counts
 * and one count. `days` is how long an unsent day is kept, today included.
 */
export const RECORDER_LIMITS = Object.freeze({ steps: STEPS, seconds: SECONDS, rows: ROWS, count: COUNT, days: DAYS });

const NAME = /^[a-z][a-z0-9-]{0,23}(\.[a-z][a-z0-9-]{0,23}){1,3}$/;
const PRODUCT = /^[a-z][a-z0-9]{1,30}$/;
const VERSION = /^\d{1,4}\.\d{1,4}\.\d{1,4}$/;
const DAY = /^\d{4}-\d\d-\d\d$/;
const ID = /^[0-9a-f]{32}$/;
const DAY_MS = SECONDS * 1000;

/** @param {number} ms @returns {string} the UTC date of an instant */
const dayOf = (ms) => new Date(ms).toISOString().slice(0, 10);

/** @returns {string} 32 hexadecimal digits that say nothing about the device */
const randomId = () => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, '0')).join('');

/**
 * Whether a row is a name, a result and a whole number within bounds.
 * @param {any} row @param {number} least @param {number} most @returns {boolean}
 */
const isRow = (row, least, most) => Array.isArray(row) && row.length === 3 && NAME.test(row[0])
  && RECORDER_RESULTS.includes(row[1]) && Number.isInteger(row[2]) && row[2] >= least && row[2] <= most;

/**
 * @typedef {[name: string, result: string, seconds: number]} RecorderStep
 * @typedef {{ format: 'steps/1', product: string, version: string, steps: RecorderStep[] }} RecorderSteps
 * @typedef {{ format: 'signals/1', product: string, version: string, day: string, counts: [name: string, result: string, count: number][] }} RecorderCounts
 * @typedef {{ counts: boolean, steps: boolean }} RecorderPermission
 * @typedef {object} RecorderOptions
 * @property {string} product - the product's key: a lowercase letter, then 1 to 30 lowercase letters or digits
 * @property {string} version - three numbers with dots between them
 * @property {readonly string[]} names - the fixed list; a step with another name is dropped
 * @property {{ getItem(key: string): string | null, setItem(key: string, value: string): void, removeItem(key: string): void }} [storage] - where to keep it between visits, such as `localStorage`; without it, in memory
 * @property {string} [key] - the storage key, `recorder` by default
 * @property {(message: RecorderCounts, id: string) => unknown} [send] - delivers one day's counts; `false` or a rejection keeps them for the next `flush`, with the same `id`
 * @property {() => number} [now] - the clock, in milliseconds
 * @property {() => string} [id] - a new random identifier per message
 * @typedef {object} Recorder
 * @property {(permission?: Partial<RecorderPermission>) => RecorderPermission} allow - gives or withdraws permission; withdrawing empties what was kept
 * @property {() => RecorderPermission} allowed
 * @property {(name: string, result: string) => boolean} record - whether the step was kept
 * @property {() => RecorderSteps | null} steps - the latest steps as a message, for the person to read and send with a question
 * @property {() => Promise<number>} flush - sends the counts of the days that are over; resolves with how many messages arrived
 */

/**
 * @param {RecorderOptions} options
 * @returns {Recorder}
 */
export function createRecorder({ product, version, names, storage, key = 'recorder', send, now = Date.now, id = randomId }) {
  if (!PRODUCT.test(product) || !VERSION.test(version) || !Array.isArray(names) || !names.every((name) => NAME.test(name)))
    throw new TypeError('createRecorder needs a product key, a version of three numbers and step names of 2 to 4 dotted parts');
  const list = new Set(names);
  /** @type {any} */
  let kept;
  try { kept = JSON.parse(storage?.getItem(key) ?? 'null'); } catch { /* unreadable storage is an empty one */ }
  let counts = kept?.counts === true;
  let steps = kept?.steps === true;
  /** Unsent days, oldest first: the day, its version, its identifier once a send was tried, and its counts by `name result`. @type {[string, string, string | 0, Record<string, number>][]} */
  let days = counts && Array.isArray(kept.days)
    ? kept.days.filter((/** @type {any} */ day) => Array.isArray(day) && DAY.test(day[0]) && VERSION.test(day[1]) && (day[2] === 0 || ID.test(day[2])) && day[3] && typeof day[3] === 'object') : [];
  /** @type {RecorderStep[]} */
  let latest = steps && kept.version === version && Array.isArray(kept.latest)
    ? kept.latest.filter((/** @type {any} */ step) => isRow(step, 0, SECONDS) && list.has(step[0])).slice(-STEPS) : [];
  let at = Number(kept?.at) || 0;
  /** @type {Promise<number> | undefined} */
  let sending;

  /** Keeps the present state; storage that is full or forbidden loses it and nothing else. */
  const save = () => {
    try {
      if (counts || steps) storage?.setItem(key, JSON.stringify({ counts, steps, days, latest, at, version }));
      else storage?.removeItem(key);
    } catch { /* the app works the same without it */ }
  };

  /**
   * Drops the days that are more than a week before `time`, and all but the
   * latest of the rest, leaving room for one more. A receiver recognises an identifier only for a while,
   * so an older day could count twice; and a host that never sends must not
   * fill the storage.
   * @param {number} time
   */
  const prune = (time) => {
    const oldest = dayOf(time - (DAYS - 1) * DAY_MS);
    days = days.filter((day) => day[0] >= oldest).slice(1 - 2 * DAYS);
  };
  prune(now());

  /** @param {Record<string, number>} rows @returns {RecorderCounts['counts']} */
  const rowsOf = (rows) => /** @type {any} */ (Object.entries(rows).map(([row, count]) => [...row.split(' '), count])
    .filter((row) => isRow(row, 1, COUNT)).slice(0, ROWS));

  const flush = async () => {
    const time = now();
    const today = dayOf(time);
    prune(time);
    let arrived = 0;
    for (const day of [...days]) {
      if (!send || !counts) break;
      if (!day[2] && day[0] === today && day[1] === version) continue;
      const rows = rowsOf(day[3]);
      let received = !rows.length;
      if (rows.length) {
        day[2] ||= id();
        save();
        try { received = await send({ format: 'signals/1', product, version: day[1], day: day[0], counts: rows }, day[2]) !== false; } catch { /* kept for the next time */ }
        if (received) arrived += 1;
      }
      if (!received) break;
      days = days.filter((other) => other !== day);
    }
    save();
    return arrived;
  };

  return {
    allow(permission = {}) {
      if (permission.counts !== undefined) counts = permission.counts === true;
      if (permission.steps !== undefined) steps = permission.steps === true;
      if (!counts) days = [];
      if (!steps) { latest = []; at = 0; }
      save();
      return { counts, steps };
    },
    allowed: () => ({ counts, steps }),
    record(name, result) {
      if (!(counts || steps) || !list.has(name) || !RECORDER_RESULTS.includes(result)) return false;
      const time = now();
      if (counts) {
        const today = dayOf(time);
        let day = days.find((open) => !open[2] && open[0] === today && open[1] === version);
        if (!day) {
          prune(time);
          days.push(day = [today, version, 0, {}]);
        }
        const row = `${name} ${result}`;
        if (row in day[3] || Object.keys(day[3]).length < ROWS) day[3][row] = Math.min((day[3][row] ?? 0) + 1, COUNT);
      }
      if (steps) {
        latest.push([name, result, latest.length ? Math.min(SECONDS, Math.max(0, Math.round((time - at) / 1000))) : 0]);
        if (latest.length > STEPS) latest.shift();
        at = time;
      }
      save();
      return true;
    },
    steps() {
      if (!latest.length) return null;
      const [[name, result], ...rest] = latest;
      return { format: 'steps/1', product, version, steps: [[name, result, 0], ...rest.map((step) => /** @type {RecorderStep} */ ([...step]))] };
    },
    flush: () => sending ??= flush().finally(() => { sending = undefined; }),
  };
}
