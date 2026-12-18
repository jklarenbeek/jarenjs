# Recording steps and daily counts

`@jarenjs/core/recorder` exports `createRecorder`, `RECORDER_RESULTS` and
`RECORDER_LIMITS`. A recorder notes what people do in an app as names from a
fixed list that the app hands in. It keeps two things, each only after its own
permission: how often each step happened per day, and the latest steps in
order. It imports nothing, never throws after it was created, and neither
message it builds has a place for free text.

The recorder does no network I/O and shows no screen. The host hands in where
to keep things (`storage`) and how to deliver a message (`send`), asks the
person for permission, and shows the steps before they are sent.

```js
import { createRecorder } from '@jarenjs/core/recorder';

const recorder = createRecorder({
  product: 'kiosk', version: '1.4.0',
  names: ['order.open', 'order.pay'],
  storage: localStorage,
  send: async (message, id) => (await fetch('/counts', { method: 'POST',
    headers: { 'content-type': 'application/json', 'idempotency-key': id },
    body: JSON.stringify(message) })).ok,
});

recorder.allow({ counts: true, steps: true }); // after the person said yes
recorder.record('order.pay', 'started');
recorder.record('order.pay', 'failed');

recorder.steps(); // the latest steps, to show and to send with a question
await recorder.flush(); // at start, and when the page is hidden
```

## Options

| Option | Rule |
| --- | --- |
| `product` | A lowercase letter, then 1 to 30 lowercase letters or digits |
| `version` | Three numbers with dots between them, nothing after them |
| `names` | The fixed list. A name has 2 to 4 parts with dots between them; a part starts with a lowercase letter and has at most 24 lowercase letters, digits or hyphens |
| `storage` | `getItem`, `setItem` and `removeItem`, as `localStorage` has them. Without it everything lives in memory until the page closes |
| `key` | The storage key, `recorder` by default |
| `send` | `(message, id) => unknown`, may be asynchronous. `false`, a throw or a rejection means it did not arrive. Without it nothing is sent |
| `now` | The clock in milliseconds, `Date.now` by default |
| `id` | Makes the identifier of a message: 32 hexadecimal digits. The default takes 16 random bytes from `crypto.getRandomValues` |

`createRecorder` throws a `TypeError` when the product, the version or a name
could not stand in a message. That is a mistake in the app, found the first
time it runs.

## Permission

`allow({ counts, steps })` gives or withdraws each permission and returns both;
`allowed()` reads them. Both are off until `allow` is called with `true`, and
only `true` gives one.

- Without a permission, `record` returns `false`, the storage sees no write and
  `send` is never called.
- Withdrawing `counts` drops every day that was not sent yet. Withdrawing
  `steps` drops the latest steps.
- With both off the storage key is removed, so not even the choice stays behind.

## The fixed list

`record(name, result)` keeps a step only when `name` is on the list and
`result` is one of `RECORDER_RESULTS`: `started`, `finished`, `helped`,
`stopped` or `failed`. Anything else is dropped and `record` returns `false`.

**Never build a name from a record.** `rows.klant-jansen` has the shape of a
step name, and so has a name made from a customer's key. The list is what keeps
such a name out: write it by hand, one name per thing the app does, and do not
add to it while the app runs. The records of `app.observe` carry the changed
place, which can hold such a key, so they are not names for a recorder.

## The latest steps: `steps/1`

`steps()` returns the latest steps as a message, or `null` when there are none.

```json
{ "format": "steps/1", "product": "kiosk", "version": "1.4.0",
  "steps": [["order.open", "finished", 0], ["order.pay", "started", 12],
            ["order.pay", "failed", 3]] }
```

- At most 50 steps, oldest first.
- The number is the whole seconds since the step before it: 0 for the first, at
  most 86,400 for a longer pause, and 0 when the clock went back. No clock time
  is in the message.
- The steps stay on the device until the host sends them, which it does with a
  question the person asks. Show them first; the person may leave them out.
- A new `version` starts with no steps, because a list belongs to its version.

## Counts per day: `signals/1`

`flush()` sends every day that is over as one message, through `send`, and
resolves with the number of messages that arrived.

```json
{ "format": "signals/1", "product": "kiosk", "version": "1.4.0",
  "day": "2027-01-14",
  "counts": [["order.pay", "started", 9], ["order.pay", "finished", 6],
             ["order.pay", "helped", 2]] }
```

- A day is a UTC date. Today is not sent, because it can still grow. A day
  counted by an earlier version is sent at once, under that version.
- At most 200 rows a day, one per name and result, and at most 10,000 a row.
  What goes past either limit is not counted.
- The message says nothing about who sent it.

## Sending again

Each message has an identifier that travels beside it, as the second argument
of `send`. It is made when the day is first sent and kept with the day.

- When `send` answers `false`, throws or rejects, the day stays and `flush`
  stops; the next `flush` sends it again **with the same identifier**, so a
  receiver that did get it the first time can recognise the repeat.
- The recorder has no timer and no backoff of its own. A day is tried again
  when the host calls `flush` again.
- A day more than a week old is dropped instead of sent. A receiver recognises
  an identifier only for a while, and an old day could otherwise count twice.
- The same rule bounds the storage: old days are dropped when the app starts,
  when a new day begins and at every `flush`, and at most 14 unsent days are
  kept. A host that never sends keeps one week of counts and no more.
- Steps recorded for a day that was already tried go into a new message with
  its own identifier, so every step is counted once.
- Two tabs of one app share one storage entry and do not see each other's
  changes: the counts of one can be lost, and a day can be sent by both under
  two identifiers. Counts are a hint about where people get stuck, not a ledger.

## What can go wrong, and what the app sees

Nothing. Storage that is full, forbidden or unreadable leaves the recorder
working from memory. A sender that fails keeps the day for later. What the
storage holds is checked against the formats when it is read and again when a
message is built, so a changed or damaged entry cannot put a name, a text or a
long number into a message.

## The formats as schemas

Both formats are published as JSON Schema (2020-12):
`@jarenjs/core/schemas/recorder/steps-1.schema.json` and
`@jarenjs/core/schemas/recorder/signals-1.schema.json`. A released format never
changes; a change is a new format, such as `steps/2`.

Two things a checker should know:

- `$` in the patterns means the very end. Some regular expression libraries let
  it match before a final line end.
- The pattern for `day` accepts 31 February. `format: date` refuses it where the
  checker asserts formats.

## Size

The entry is one module. Bundled alone and minified it is under 1,500 bytes
gzipped, and `npm run test:tree-shaking` holds it there.
