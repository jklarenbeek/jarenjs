//@ts-check
/**
 * @file The recorder (`@jarenjs/core/recorder`): nothing is kept or sent
 * without permission, only names from the fixed list are recorded, both
 * messages stay inside their published schemas whatever the app or the
 * storage hands in, a day's counts are sent once and again with the same
 * identifier until they arrive, and no failure of storage or sending
 * reaches the app.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';

import { createRecorder, RECORDER_LIMITS, RECORDER_RESULTS } from '@jarenjs/core/recorder';
import { JarenValidator } from '@jarenjs/validate';
import { dateTimeFormats } from '@jarenjs/formats';

const SCHEMAS = new URL('../../packages/core/schemas/recorder/', import.meta.url);
const EXAMPLES = new URL('./fixtures/recorder/', import.meta.url);
const json = (/** @type {URL} */ url) => JSON.parse(readFileSync(url, 'utf8'));
const checker = (/** @type {string} */ file) => new JarenValidator({ formatAssertion: true }).addFormats(dateTimeFormats).compile(json(new URL(file, SCHEMAS)));
const isSteps = checker('steps-1.schema.json');
const isCounts = checker('signals-1.schema.json');

const NAMES = ['order.open', 'order.pay', 'menu.search.open'];
const DAY = 86400000;
const START = Date.UTC(2027, 0, 14, 9);

/** A storage like `localStorage` that counts its writes. */
function memory(initial = {}) {
  /** @type {Record<string, string>} */
  const items = { ...initial };
  const calls = { set: 0, remove: 0 };
  return {
    items, calls,
    getItem: (/** @type {string} */ key) => items[key] ?? null,
    setItem: (/** @type {string} */ key, /** @type {string} */ value) => { calls.set += 1; items[key] = value; },
    removeItem: (/** @type {string} */ key) => { calls.remove += 1; delete items[key]; },
  };
}

/**
 * A recorder on a clock the test moves, with a sender that keeps what it got.
 * @param {Record<string, any>} [options]
 */
function bench(options = {}) {
  const clock = { now: START };
  /** @type {{ message: any, id: string }[]} */
  const sent = [];
  let next = 0;
  const settings = {
    product: 'kiosk', version: '1.4.0', names: NAMES, storage: memory(),
    now: () => clock.now,
    id: () => (next += 1).toString(16).padStart(32, '0'),
    send: (/** @type {any} */ message, /** @type {string} */ id) => { sent.push({ message, id }); },
    ...options,
  };
  return {
    clock, sent, storage: settings.storage, recorder: createRecorder(settings),
    /** The same app opened again, on what the storage kept. */
    again: (more = {}) => createRecorder({ ...settings, ...more }),
  };
}

describe('createRecorder — what it accepts', () => {
  it('refuses a product, a version or a list a message could not carry', () => {
    const good = { product: 'kiosk', version: '1.4.0', names: NAMES };
    assert.ok(createRecorder(good));
    for (const wrong of [{ product: 'Kiosk' }, { product: 'my kiosk' }, { version: '1.4' }, { version: '1.4.0-beta' }, { names: 'order.open' },
      { names: ['order'] }, { names: ['Order.open'] }, { names: ['anna@example.test'] }, { names: ['order.open\n'] }, { names: ['a.b.c.d.e'] }]) {
      assert.throws(() => createRecorder({ ...good, .../** @type {any} */ (wrong) }), TypeError, JSON.stringify(wrong));
    }
  });

  it('names the five results and the limits of a message', () => {
    assert.deepEqual(RECORDER_RESULTS, ['started', 'finished', 'helped', 'stopped', 'failed']);
    assert.deepEqual(RECORDER_LIMITS, { steps: 50, seconds: 86400, rows: 200, count: 10000, days: 7 });
    assert.ok(Object.isFrozen(RECORDER_RESULTS) && Object.isFrozen(RECORDER_LIMITS));
  });
});

describe('createRecorder — permission', () => {
  it('keeps and sends nothing until somebody allows it', async () => {
    const { recorder, storage, sent } = bench();
    assert.deepEqual(recorder.allowed(), { counts: false, steps: false });
    assert.equal(recorder.record('order.open', 'started'), false);
    assert.equal(recorder.steps(), null);
    assert.equal(await recorder.flush(), 0);
    assert.deepEqual([storage.items, storage.calls.set, sent], [{}, 0, []]);
  });

  it('remembers each permission apart, and only `true` gives one', () => {
    const { recorder, again } = bench();
    assert.deepEqual(recorder.allow({ steps: true }), { counts: false, steps: true });
    assert.deepEqual(again().allowed(), { counts: false, steps: true });
    assert.deepEqual(recorder.allow({ counts: /** @type {any} */ ('yes') }), { counts: false, steps: true });
    assert.deepEqual(recorder.allow(), { counts: false, steps: true });
  });

  it('with steps alone it keeps no counts, and with counts alone no steps', async () => {
    const one = bench();
    one.recorder.allow({ steps: true });
    one.recorder.record('order.open', 'finished');
    one.clock.now += DAY;
    assert.equal(await one.recorder.flush(), 0);
    assert.deepEqual(JSON.parse(one.storage.items.recorder).days, []);
    const other = bench();
    other.recorder.allow({ counts: true });
    other.recorder.record('order.open', 'finished');
    assert.equal(other.recorder.steps(), null);
    assert.deepEqual(JSON.parse(other.storage.items.recorder).latest, []);
  });

  it('empties what was kept when permission is withdrawn', async () => {
    const { recorder, storage, sent, clock } = bench();
    recorder.allow({ counts: true, steps: true });
    recorder.record('order.open', 'finished');
    clock.now += DAY;
    recorder.allow({ steps: false });
    assert.equal(recorder.steps(), null);
    assert.deepEqual(JSON.parse(storage.items.recorder).latest, []);
    recorder.allow({ counts: false });
    assert.deepEqual(storage.items, {}, 'nothing is left, not even the choice');
    assert.equal(await recorder.flush(), 0);
    assert.deepEqual(sent, [], 'a day that was waiting is never sent after that');
    recorder.allow({ counts: true, steps: true });
    assert.equal(recorder.steps(), null);
    clock.now += DAY;
    assert.equal(await recorder.flush(), 0);
    assert.deepEqual(sent, [], 'allowing again does not bring the old days back');
  });

  it('sends no further day when permission is withdrawn while one is under way', async () => {
    /** @type {string[]} */
    const tried = [];
    /** @type {any} */
    let recorder = null;
    const built = bench({ send: (/** @type {any} */ message) => { tried.push(message.day); recorder.allow({ counts: false }); } });
    ({ recorder } = built);
    recorder.allow({ counts: true });
    for (let day = 0; day < 3; day += 1) { recorder.record('order.open', 'started'); built.clock.now += DAY; }
    await recorder.flush();
    assert.deepEqual(tried, ['2027-01-14']);
    assert.deepEqual(built.storage.items, {});
  });
});

describe('createRecorder — the fixed list', () => {
  it('drops a name that is not on the list, however much it looks like one, and an unknown result', () => {
    const { recorder, storage } = bench();
    recorder.allow({ counts: true, steps: true });
    const before = storage.items.recorder;
    for (const [name, result] of [['rows.klant-jansen', 'finished'], ['order.refund', 'started'], ['order.open', 'done'], ['', ''], [undefined, undefined], ['toString', 'started'], ['order.open ', 'started']]) {
      assert.equal(recorder.record(/** @type {any} */ (name), /** @type {any} */ (result)), false);
    }
    assert.equal(storage.items.recorder, before);
    assert.equal(recorder.steps(), null);
  });
});

describe('createRecorder — the latest steps', () => {
  it('gives them oldest first, with the seconds since the step before and no clock time', () => {
    const { recorder, clock, storage } = bench();
    recorder.allow({ steps: true });
    assert.equal(recorder.record('order.open', 'finished'), true);
    clock.now += 12400;
    recorder.record('order.pay', 'started');
    clock.now += 2600;
    recorder.record('order.pay', 'failed');
    const message = recorder.steps();
    assert.deepEqual(message, { format: 'steps/1', product: 'kiosk', version: '1.4.0', steps: [['order.open', 'finished', 0], ['order.pay', 'started', 12], ['order.pay', 'failed', 3]] });
    assert.equal(isSteps(message), true);
    assert.doesNotMatch(JSON.stringify(message), /2027|T09/u);
    for (const step of /** @type {any} */ (message).steps) step[0] = 'changed.by-the-reader';
    assert.deepEqual(recorder.steps()?.steps.map((step) => step[0]), ['order.open', 'order.pay', 'order.pay'], 'a message is a copy');
    assert.equal(storage.items.recorder.includes('order.pay'), true);
  });

  it('keeps the latest 50, the first of them at 0 seconds', () => {
    const { recorder, clock } = bench();
    recorder.allow({ steps: true });
    for (let step = 0; step < 120; step += 1) { clock.now += 2000; recorder.record(step % 2 ? 'order.pay' : 'order.open', 'started'); }
    const message = recorder.steps();
    assert.equal(message?.steps.length, 50);
    assert.deepEqual([message?.steps[0], message?.steps[49]], [['order.open', 'started', 0], ['order.pay', 'started', 2]]);
    assert.equal(isSteps(message), true);
  });

  it('sends a pause longer than a day as a day, and a clock that went back as no pause', () => {
    const { recorder, clock } = bench();
    recorder.allow({ steps: true });
    recorder.record('order.open', 'started');
    clock.now += 9 * DAY;
    recorder.record('order.open', 'stopped');
    clock.now -= 3 * DAY;
    recorder.record('order.open', 'helped');
    assert.deepEqual(recorder.steps()?.steps.map((step) => step[2]), [0, 86400, 0]);
    assert.equal(isSteps(recorder.steps()), true);
  });

  it('has them again after the app is opened again, and not after a new version', () => {
    const { recorder, again, clock } = bench();
    recorder.allow({ steps: true });
    recorder.record('order.open', 'finished');
    clock.now += 5000;
    const reopened = again();
    reopened.record('order.pay', 'started');
    assert.deepEqual(reopened.steps()?.steps, [['order.open', 'finished', 0], ['order.pay', 'started', 5]]);
    const updated = again({ version: '1.5.0' });
    assert.equal(updated.steps(), null, 'a list belongs to its version');
    assert.deepEqual(updated.allowed(), { counts: false, steps: true });
  });
});

describe('createRecorder — counts per day', () => {
  it('sends a day when it is over, once, and keeps today', async () => {
    const { recorder, clock, sent } = bench();
    recorder.allow({ counts: true });
    for (const result of ['started', 'started', 'finished', 'helped']) recorder.record('order.pay', result);
    recorder.record('order.open', 'finished');
    assert.equal(await recorder.flush(), 0);
    assert.deepEqual(sent, [], 'today can still grow');
    clock.now += DAY;
    recorder.record('order.open', 'started');
    assert.equal(await recorder.flush(), 1);
    assert.deepEqual(sent, [{ id: '00000000000000000000000000000001', message: { format: 'signals/1', product: 'kiosk', version: '1.4.0', day: '2027-01-14',
      counts: [['order.pay', 'started', 2], ['order.pay', 'finished', 1], ['order.pay', 'helped', 1], ['order.open', 'finished', 1]] } }]);
    assert.equal(isCounts(sent[0].message), true);
    assert.equal(await recorder.flush(), 0);
    assert.equal(sent.length, 1);
    clock.now += DAY;
    assert.equal(await recorder.flush(), 1);
    assert.deepEqual([sent[1].message.day, sent[1].message.counts], ['2027-01-15', [['order.open', 'started', 1]]]);
  });

  it('holds a day at 200 rows and a count at 10,000', async () => {
    const names = Array.from({ length: 60 }, (_, index) => `step.n${index}`);
    const { recorder, clock, sent } = bench({ names });
    recorder.allow({ counts: true });
    for (const name of names) for (const result of RECORDER_RESULTS) recorder.record(name, result);
    for (let times = 0; times < 10050; times += 1) recorder.record('step.n0', 'started');
    clock.now += DAY;
    await recorder.flush();
    const [{ message }] = sent;
    assert.equal(message.counts.length, 200);
    assert.deepEqual(message.counts[0], ['step.n0', 'started', 10000]);
    assert.equal(message.counts.some((/** @type {any} */ row) => row[0] === 'step.n40'), false, 'the rows past the limit were never kept');
    assert.equal(isCounts(message), true);
  });

  it('closes a day under the version that counted it when the app is updated', async () => {
    const { recorder, again, sent } = bench();
    recorder.allow({ counts: true });
    recorder.record('order.open', 'started');
    const updated = again({ version: '1.5.0', names: ['order.begin'] });
    updated.record('order.begin', 'started');
    assert.equal(await updated.flush(), 1);
    assert.deepEqual([sent[0].message.version, sent[0].message.counts], ['1.4.0', [['order.open', 'started', 1]]]);
  });

  it('has the days again after the app is opened again', async () => {
    const { recorder, again, clock, sent } = bench();
    recorder.allow({ counts: true });
    recorder.record('order.open', 'started');
    clock.now += DAY;
    assert.equal(await again().flush(), 1);
    assert.equal(sent[0].message.day, '2027-01-14');
  });
});

describe('createRecorder — sending again', () => {
  for (const [how, failure] of /** @type {[string, () => unknown][]} */ ([['answers false', () => false], ['rejects', () => Promise.reject(new Error('offline'))], ['throws', () => { throw new Error('offline'); }]])) {
    it(`keeps a day whose sender ${how}, and sends it again with the same identifier`, async () => {
      /** @type {{ day: string, id: string }[]} */
      const tried = [];
      let online = false;
      const { recorder, again, clock } = bench({ send: (/** @type {any} */ message, /** @type {string} */ id) => { tried.push({ day: message.day, id }); return online ? undefined : failure(); } });
      recorder.allow({ counts: true });
      recorder.record('order.open', 'started');
      clock.now += DAY;
      recorder.record('order.open', 'started');
      clock.now += DAY;
      assert.equal(await recorder.flush(), 0);
      assert.equal(tried.length, 1, 'the next day is not tried while the receiver is away');
      assert.equal(await again().flush(), 0, 'nor after the app is opened again');
      online = true;
      assert.equal(await recorder.flush(), 2);
      assert.deepEqual(tried.map((attempt) => attempt.day), ['2027-01-14', '2027-01-14', '2027-01-14', '2027-01-15']);
      assert.equal(new Set(tried.slice(0, 3).map((attempt) => attempt.id)).size, 1);
      assert.notEqual(tried[3].id, tried[0].id);
      assert.equal(await recorder.flush(), 0);
    });
  }

  it('counts every step once when a day that was tried gets more steps', async () => {
    let online = false;
    /** @type {any[]} */
    const arrived = [];
    const { recorder, clock } = bench({ send: (/** @type {any} */ message, /** @type {string} */ id) => { if (!online) return false; arrived.push({ ...message, id }); return true; } });
    recorder.allow({ counts: true });
    recorder.record('order.open', 'started');
    clock.now += DAY;
    await recorder.flush();
    clock.now -= DAY;
    recorder.record('order.open', 'started');
    recorder.record('order.open', 'started');
    clock.now += 2 * DAY;
    online = true;
    assert.equal(await recorder.flush(), 2);
    assert.deepEqual(arrived.map((message) => [message.day, message.counts[0][2]]), [['2027-01-14', 1], ['2027-01-14', 2]]);
    assert.notEqual(arrived[0].id, arrived[1].id);
  });

  it('runs one flush at a time', async () => {
    /** @type {(value?: unknown) => void} */
    let release = () => {};
    let calls = 0;
    const { recorder, clock } = bench({ send: () => { calls += 1; return new Promise((resolve) => { release = resolve; }); } });
    recorder.allow({ counts: true });
    recorder.record('order.open', 'started');
    clock.now += DAY;
    const first = recorder.flush();
    const second = recorder.flush();
    assert.equal(first, second);
    await Promise.resolve();
    release();
    assert.equal(await first, 1);
    assert.equal(calls, 1);
    assert.equal(await recorder.flush(), 0);
  });

  it('drops a day that is more than a week old instead of sending it', async () => {
    let online = false;
    /** @type {string[]} */
    const arrived = [];
    const { recorder, clock, storage } = bench({ send: (/** @type {any} */ message) => { if (online) arrived.push(message.day); return online; } });
    recorder.allow({ counts: true });
    for (let day = 0; day < 10; day += 1) { recorder.record('order.open', 'started'); await recorder.flush(); clock.now += DAY; }
    online = true;
    assert.equal(await recorder.flush(), 6);
    assert.deepEqual(arrived, ['2027-01-18', '2027-01-19', '2027-01-20', '2027-01-21', '2027-01-22', '2027-01-23']);
    assert.deepEqual(JSON.parse(storage.items.recorder).days, []);
  });

  it('without a sender it keeps the week and sends nothing', async () => {
    const { recorder, clock, storage } = bench({ send: undefined });
    recorder.allow({ counts: true });
    for (let day = 0; day < 10; day += 1) { recorder.record('order.open', 'started'); clock.now += DAY; }
    assert.equal(await recorder.flush(), 0);
    assert.equal(JSON.parse(storage.items.recorder).days.length, 6);
  });

  it('never keeps more than a week when the host never sends, and no more than 14 days whatever the clock does', () => {
    const { recorder, clock, storage, again } = bench();
    recorder.allow({ counts: true });
    const kept = () => JSON.parse(storage.items.recorder).days.map((/** @type {any} */ day) => day[0]);
    for (let day = 0; day < 40; day += 1) { recorder.record('order.open', 'started'); clock.now += DAY; }
    assert.deepEqual(kept(), ['2027-02-16', '2027-02-17', '2027-02-18', '2027-02-19', '2027-02-20', '2027-02-21', '2027-02-22']);
    for (let jump = 0; jump < 40; jump += 1) { clock.now = START + (1000 - jump * 10) * DAY; recorder.record('order.open', 'started'); }
    assert.equal(kept().length, 14);
    const many = Array.from({ length: 500 }, (_, index) => [`2027-01-${String(10 + (index % 5)).padStart(2, '0')}`, '1.4.0', 0, { 'order.open started': 1 }]);
    storage.items.recorder = JSON.stringify({ counts: true, steps: false, days: many, latest: [], at: 0, version: '1.4.0' });
    clock.now = START;
    again().record('order.open', 'started');
    assert.ok(kept().length <= 14, `${kept().length} days`);
  });
});

describe('createRecorder — nobody waits for it', () => {
  it('works from memory when the storage refuses every call', async () => {
    const refuse = () => { throw new Error('QuotaExceededError'); };
    const { recorder, clock, sent } = bench({ storage: { getItem: refuse, setItem: refuse, removeItem: refuse } });
    assert.deepEqual(recorder.allow({ counts: true, steps: true }), { counts: true, steps: true });
    assert.equal(recorder.record('order.open', 'started'), true);
    assert.equal(recorder.steps()?.steps.length, 1);
    clock.now += DAY;
    assert.equal(await recorder.flush(), 1);
    assert.equal(sent.length, 1);
    assert.deepEqual(recorder.allow({ counts: false, steps: false }), { counts: false, steps: false });
  });

  it('works without a storage, a sender, a clock or an identifier of its own', async () => {
    const recorder = createRecorder({ product: 'kiosk', version: '1.4.0', names: NAMES });
    recorder.allow({ counts: true, steps: true });
    assert.equal(recorder.record('order.open', 'started'), true);
    assert.equal(isSteps(recorder.steps()), true);
    assert.equal(await recorder.flush(), 0);
    /** @type {string[]} */
    const ids = [];
    let now = START;
    const real = createRecorder({ product: 'kiosk', version: '1.4.0', names: NAMES, now: () => now, send: (_message, id) => { ids.push(id); } });
    real.allow({ counts: true });
    for (let day = 0; day < 3; day += 1) { real.record('order.open', 'started'); now += DAY; }
    assert.equal(await real.flush(), 3);
    assert.equal(new Set(ids).size, 3);
    for (const id of ids) assert.match(id, /^[0-9a-f]{32}$/u);
  });
});

describe('createRecorder — what the storage holds is not trusted', () => {
  const kept = (/** @type {any} */ state) => memory({ recorder: typeof state === 'string' ? state : JSON.stringify(state) });

  it('starts empty and without permission on anything it cannot read', () => {
    for (const state of ['', '{', 'null', '7', '"text"', '[]', { counts: 'true', steps: 1 }, { counts: true, steps: true, days: 'Anna', latest: { 0: 'Anna' }, at: 'Anna', version: '1.4.0' }]) {
      const { recorder } = bench({ storage: kept(state) });
      assert.equal(recorder.steps(), null, JSON.stringify(state));
      assert.equal(recorder.record('order.open', 'started'), recorder.allowed().counts || recorder.allowed().steps);
    }
    assert.deepEqual(bench({ storage: kept({ counts: 'true', steps: 1 }) }).recorder.allowed(), { counts: false, steps: false });
  });

  it('sends no row, day, version or identifier that is not in the format, and no step that is not on the list', async () => {
    const state = {
      counts: true, steps: true, at: START, version: '1.4.0',
      latest: [['order.open', 'finished', 0], ['anna.jansen', 'finished', 4], ['order.pay', 'Anna', 4], ['order.pay', 'failed', '4'], ['order.pay', 'failed', 4.5], ['order.pay', 'failed', -1],
        ['order.pay', 'failed', 90000], ['order.pay', 'failed', 4, 'Anna'], 'Anna', null, ['order.pay', 'failed', 7]],
      days: [
        ['2027-01-10', '1.4.0', 0, { 'order.open started': 3, 'Anna Jansen': 2, 'anna@example.test started': 1, 'order.open started Anna': 1, 'order.pay failed': 0, 'order.pay helped': 10001, 'order.pay finished': 1.5, 'order.pay stopped': '4' }],
        ['10 January', '1.4.0', 0, { 'order.open started': 1 }],
        ['2027-01-11', 'Anna', 0, { 'order.open started': 1 }],
        ['2027-01-11', '1.4.0', 'Anna', { 'order.open started': 1 }],
        ['2027-01-11', '1.4.0', 0, 'Anna'],
        ['2027-01-11', '1.4.0', 0, null],
        'Anna', null,
        ['2027-01-12', '1.4.0', 0, { 'Anna Jansen': 1 }],
        ['2027-01-13', '1.3.9', 'ffffffffffffffffffffffffffffffff', { 'old.name finished': 2 }],
      ],
    };
    const { recorder, sent } = bench({ storage: kept(state) });
    assert.deepEqual(recorder.steps()?.steps, [['order.open', 'finished', 0], ['order.pay', 'failed', 7]]);
    assert.equal(await recorder.flush(), 2);
    assert.deepEqual(sent, [
      { id: '00000000000000000000000000000001', message: { format: 'signals/1', product: 'kiosk', version: '1.4.0', day: '2027-01-10', counts: [['order.open', 'started', 3]] } },
      { id: 'ffffffffffffffffffffffffffffffff', message: { format: 'signals/1', product: 'kiosk', version: '1.3.9', day: '2027-01-13', counts: [['old.name', 'finished', 2]] } },
    ]);
    for (const { message } of sent) assert.equal(isCounts(message), true);
    assert.doesNotMatch(JSON.stringify([sent, recorder.steps()]), /anna/iu);
  });
});

describe('createRecorder — no personal detail leaves', () => {
  it('1,000 invented visits with a name in every argument put none of them in a message or in the storage', async () => {
    const people = ['Anna Jansen', 'anna@example.test', '+31 6 12345678', 'klant-jansen', 'NL91ABNA0417164300', '2019-05-04'];
    let seed = 20270114;
    const random = () => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed / 2 ** 32; };
    const pick = (/** @type {readonly any[]} */ list) => list[Math.floor(random() * list.length)];
    const hostile = [...people, ...people.map((person) => `rows.${person}`), ...people.map((person) => `order.open ${person}`), 'rows.klant-jansen', 'customer.anna.jansen'];
    /** @type {any[]} */
    const messages = [];
    const storage = memory();
    const clock = { now: START };
    for (let visit = 0; visit < 1000; visit += 1) {
      const recorder = createRecorder({ product: 'kiosk', version: `1.${visit % 3}.0`, names: NAMES, storage, now: () => clock.now,
        send: (/** @type {any} */ message, /** @type {string} */ id) => { messages.push(message); assert.match(id, /^[0-9a-f]{32}$/u); return random() > 0.3; } });
      recorder.allow({ counts: true, steps: random() > 0.2 });
      for (let step = 0; step < 12; step += 1) {
        clock.now += Math.floor(random() * 7_200_000);
        recorder.record(random() > 0.5 ? pick(NAMES) : pick(hostile), random() > 0.2 ? pick(RECORDER_RESULTS) : pick(people));
      }
      const steps = recorder.steps();
      if (steps) { messages.push(steps); assert.equal(isSteps(steps), true); }
      await recorder.flush();
    }
    const counts = messages.filter((message) => message.format === 'signals/1');
    assert.ok(counts.length > 100 && messages.length - counts.length > 500, `${counts.length} count messages of ${messages.length}`);
    for (const message of counts) assert.equal(isCounts(message), true);
    const everything = JSON.stringify(messages) + JSON.stringify(storage.items);
    for (const person of [...people, 'jansen', 'anna', 'rows.', 'customer']) assert.equal(everything.toLowerCase().includes(person.toLowerCase()), false, person);
    const allowed = new Set(NAMES);
    for (const message of messages) for (const row of message.steps ?? message.counts) assert.ok(allowed.has(row[0]), row[0]);
  });
});

describe('the published formats — a checker holds them', () => {
  for (const [format, holds] of /** @type {[string, (value: unknown) => boolean][]} */ ([['steps', isSteps], ['signals', isCounts]])) {
    it(`${format}: every accepted example passes and every refused one fails`, () => {
      const accept = readdirSync(new URL('accept/', EXAMPLES)).filter((file) => file.startsWith(`${format}`));
      const refuse = readdirSync(new URL('refuse/', EXAMPLES)).filter((file) => file.startsWith(`${format}`));
      assert.ok(accept.length >= 3 && refuse.length >= 8, `${accept.length} accepted and ${refuse.length} refused examples`);
      for (const file of accept) assert.equal(holds(json(new URL(`accept/${file}`, EXAMPLES))), true, file);
      for (const file of refuse) assert.equal(holds(json(new URL(`refuse/${file}`, EXAMPLES))), false, file);
    });
  }
});
