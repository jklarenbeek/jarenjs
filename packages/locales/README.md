# @jarenjs/locales

Locale packs (message catalogs) for the error messages of
[`@jarenjs/validate`](../validate/README.md),
[`@jarenjs/forms`](../forms/README.md),
[`@jarenjs/contract`](../contract/README.md) and the query engine of
[`@jarenjs/json`](../json/README.md), the accessible names
[`@jarenjs/md`](../../components/md/README.md) writes, and the calendar
language `@jarenjs/core/dates` refuses to invent.

Jaren validators and form checks never bake prose into the hot path: every
failure carries a stable message key (`msgid`) plus raw structured
`params`, and human text is produced at report/render time through a
**catalog** - a plain flat object of closures. This package is the home of
the non-English catalogs. The normative contract (message-key registry,
template syntax, resolution precedence) lives in
[`packages/validate/docs/ERROR-MESSAGES.md`](../validate/docs/ERROR-MESSAGES.md).

## Usage

Post-hoc localization of a collect-mode validation result:

```js
import { JarenValidator, compileMessageCatalog, localizeErrors } from '@jarenjs/validate';
import { nl } from '@jarenjs/locales';

const catalog = compileMessageCatalog(nl);
const validator = new JarenValidator({ collectErrors: true });
const validate = validator.compile({ type: 'string', minLength: 2 });

const result = validate('x');
localizeErrors(result.errors, catalog);
// result.errors[0].message === 'mag niet minder dan 2 tekens bevatten'
```

Per-keystroke form feedback in Dutch:

```js
import { buildFormModel, validateAllFields, compileMessageCatalog } from '@jarenjs/forms';
import { nl } from '@jarenjs/locales';

const catalog = compileMessageCatalog(nl);
const errors = validateAllFields(model, data, catalog);
// errors['/name'][0].message === 'Dit veld is verplicht'
```

Subpath import when you only want one pack (tree-shaking friendly either
way - the package is `sideEffects: false`):

```js
import { nl } from '@jarenjs/locales/nl';
```

## Calendar language

`@jarenjs/core/dates` is locale-free by design: its `MMMM`, `EEE` and `a`
pattern tokens raise rather than fall back to English. Every pack carries
the data those tokens need, on the same flat msgid machinery as the error
messages, and `compileDateLocale` turns a pack into the frozen record a
formatter and a UI read:

```js
import { compileDateFormat, parseRFC3339Parts } from '@jarenjs/core/dates';
import { compileDateLocale, nl } from '@jarenjs/locales';

const dates = compileDateLocale(nl);
const long = compileDateFormat('EEEE d MMMM yyyy', dates.names);
long(parseRFC3339Parts('2026-07-05'));           // 'zondag 5 juli 2026'
dates.relative(-3, 'day');                        // '3 dagen geleden'
dates.relative(-1, 'day', { numeric: 'auto' });   // 'gisteren'
dates.formatName('date-time');                    // 'datum en tijd'
```

The compiled record has three members: `names` (the five arrays
`compileDateFormat` takes), `relative(amount, unit, options?)` and
`formatName(format)`. `relative` takes an **explicit signed amount** -
negative is past, positive is future - and reads no clock; deciding how
long ago something was is the caller's job, and phrasing it is this
package's. `numeric: 'auto'` reaches for `yesterday`/`today`/`tomorrow`
and `now` only where they are exact (a whole day away, a zero-second
offset); a fractional amount, an unsupported unit and an unknown mode are
each refused. Compilation reads the catalog once, so a formatter built
from `names` costs no message lookup per date.

The msgids are closed and mechanical, so a pack cannot half-cover them:

| Family | Keys |
|---|---|
| months | `date/month/01`…`12` × `/wide`, `/short` |
| weekdays | `date/weekday/0`…`6` × `/wide`, `/short` (Sunday = 0) |
| day period | `date/meridiem/am`, `date/meridiem/pm` |
| relative | `date/relative/{second,minute,hour,day,week,month,year}/{past,future}` |
| named days | `date/relative/{now,yesterday,today,tomorrow}` |
| format names | `format/name/{date,time,date-time,duration,iso-date,iso-time,iso-date-time}` |

`dateMessagesEn` is the English set and the canonical key list. Name
entries take no parameters; a relative entry receives the **absolute**
amount as `{ value }` and owns its language's plural and case grammar -
the direction is already in the key. A pack authors the forty name keys
through `dateNameEntries({ months, monthsShort, weekdays, weekdaysShort,
meridiem })`, which checks the lengths as it expands them.

Two consequences worth knowing before writing a pack. The month array
feeds a *pattern*, so a language that inflects months by position ships
the **format** forms rather than the standalone ones (Russian's
`5 июля 2026`, not `июль`). And a language whose abbreviations equal its
full names ships them equal (Arabic, Japanese, Chinese) rather than
inventing shorter ones.

### Format display names, and why they exist

A format's name is its wire name - `date-time`, `iso-time` - which is
English by construction. Interpolated into a translated sentence it reads
as gibberish: a Dutch user used to be told *"Moet een geldige date-time
zijn"*. `@jarenjs/forms` now resolves `format/name/<format>` through the
catalog it is rendering with, so the same failure reads *"Moet een
geldige datum en tijd zijn"* while the error's own
`params.format` stays `'date-time'` - structural, so re-rendering it in a
second language answers in that language rather than repeating the first
one's noun. A format the catalog cannot name keeps its own, which is the
readable answer for names that are already words (`email`, `hostname`)
and the only possible one for a format this repository has never heard of.

### The optional `Intl` provider

`createIntlDateLocale(locale, options?)` builds the same shape out of the
platform's ICU data, for a host that wants a hundred locales more than it
wants byte stability:

```js
import { createIntlDateLocale } from '@jarenjs/locales/intl-dates';

const dates = createIntlDateLocale('hu-HU');   // same three members
```

It is a separate module and an explicit call because it cannot be the
default. ICU output moves between Node versions and between a browser and
a server, and this repository's own site is server-rendered under
byte-comparison tests. Nothing on the default path constructs an `Intl`
object, and a bundler drops the provider from a bundle that never calls
it. ICU has no date-format display names, so that member carries the
repository's English ones unless `options.formatNames` overrides them.

### The optional `Intl` zone provider

The same idea one seam over. `@jarenjs/core/series` reads its calendar
boundaries on a clock, and a clock that is a named zone needs a
`provider` — a tzdb — that the kernel refuses to bundle, because a
bundled table is megabytes that go stale on a government's timetable.
`createIntlZoneProvider(options?)` is that provider, over the host's ICU:

```js
import { createIntlZoneProvider } from '@jarenjs/locales/intl-zones';
import { resolveClock, compileBuckets } from '@jarenjs/core/series';

const provider = createIntlZoneProvider();

const clock = resolveClock({ zone: 'Europe/Amsterdam', provider, disambiguation: 'later' });
clock.epochOf({ year: 2026, month: 3, day: 29, hours: 2, minutes: 30, seconds: 0 });
// 2026-03-29T01:30:00Z — 02:30 never happened that morning; 'later' is 03:30 CEST

compileBuckets('P1D', { zone: 'Australia/Adelaide', provider }).floor(Date.UTC(2026, 3, 5, 12));
// 2026-04-04T13:30:00Z — local midnight on the day the clock went back, 25 hours long
```

The seam is unchanged: `@jarenjs/core` still bundles no zone data, a
named zone with no provider is still a refusal, and this module is what
a host passes to answer it. Three rules hold it honest. **It never reads
the host's own zone** — every call names its zone, and there is no
default that asks the process where it is, because that hidden clock is
exactly what the seam exists to forbid. **An unknown name is a refusal
naming it**, never a quiet UTC that is right for eight months of the
year. And **the hard half is answered exactly**: on a spring-forward day
02:30 never happens and on a fall-back day it happens twice, so
`toEpoch(parts, zone, disambiguation)` verifies every candidate instant
by reading its wall clock back. Two that read back are a fold, and
`'earlier'`/`'later'` are the smaller and the larger; none is a gap, and
`'earlier'` is the wall clock read with the offset in force after the
transition (that far *before* the gap), `'later'` the reading with the
offset before it (that far after) — one transition apart either way.
`'reject'`, the kernel's default, answers both with `NaN`, which the
kernel turns into a refusal naming the local time. A fraction of a
second finer than a millisecond is cut, as JavaScript's `Date` reads
it (`09:00:05.9996` is `09:00:05.999`), never rounded into the next
second, exactly as the kernel's fixed-offset clock cuts it. Offsets are derived
from the wall clock rather than parsed from a `GMT+02:00` string, so a
historical `-00:44:30` is exact.

The provider also answers the seam's optional members, which
`@jarenjs/core/calendar` reads to classify a local time before any
policy picks an instant. `candidates(parts, zone)` is the same probe
without the choice: `{ candidates }`, one `{ instant, offsetMinutes }`
for a time that exists or two ascending for a fold, and for a gap no
candidate plus `offsets: { before, after }`. `identity` is
`{ name: 'intl', revision }`, where `revision` is whatever
`options.revision` named (the tzdata version the hosts run, say) or
`'unrecorded'`; the provider never reads or invents one.
`offsetChanges(from, to, zone)` lists the zone's changes of offset with
`from <= at <= to` as `[{ at, before, after }]` (offsets in minutes
east), so a zoned SECONDLY or MINUTELY expansion passes a wall-clock
hour with no change in one step instead of asking about every second.
ICU answers offsets at instants, not a list of changes, so the provider
reads the offset every `step` milliseconds (`options.step`, a day by
default) and bisects to the millisecond between two readings that
differ. It is exact while a zone's offset changes at most once per
`step`: a change and its undoing inside one step are not seen. The IANA
database's closest two changes of one zone are about seven days apart
(America/Recife in 2000); a host whose data may hold closer ones lowers
`step`. The provider's members are `toParts`, `toEpoch`, `candidates`,
`offsetChanges` and `identity`: a host that compares its key set sees
the new member. See [CALENDAR.md](../core/docs/CALENDAR.md).

Like `createIntlDateLocale`, it is opt-in for the reason the header of
that module gives: ICU output moves between Node versions and between a
browser and a server. Here that means the *tzdata* — a zone whose rules
changed last year answers differently on a host whose ICU predates the
change — so a consumer that needs the same instant on every host pins
the tzdata its hosts run. Nothing runs at module load, and a bundler
drops the provider from a bundle that never calls it. Formatters are
built once per zone and kept in a bounded, least-recently-used cache of
`ZONE_CACHE_LIMIT` zones (`options.zones` resizes it), so a generated
stream of zone names cannot grow it without limit.

## Number language

A query writes a number as text through a **decimal format**: the
characters XPath F&O `fn:format-number` reads its picture with and writes
its digits in. Every pack carries its language's format as data, taken
from CLDR as ICU 78.3 ships it and committed, so a price renders the same
on every Node version; `compileNumberLocale` turns a pack into the frozen
record `@jarenjs/json`'s `$format-number` and `$quantity` take through
the `decimalFormats` compile option:

```js
import { compileJsonQuery } from '@jarenjs/json';
import { compileNumberLocale, nl } from '@jarenjs/locales';

const decimalFormats = { nl: compileNumberLocale(nl).decimalFormat };
compileJsonQuery({ '$format-number': ['$.price', '€ #.##0,00', 'nl'] }, { decimalFormats })({ price: 1234.5 });
// '€ 1.234,50'
compileJsonQuery({ $quantity: ['$.label', 'g', 'nl'] }, { decimalFormats })({ label: 'Inhoud 1,5 kg' });
// 1500
```

The picture is written in the format's own characters: under `nl` the
decimal separator is `,`, so `'#,##0.00'` reads as a fraction and is
refused, and the Dutch picture is `'#.##0,00'`.

Host code reads and writes a plain number with the same record, through
`formatNumber` and `parseNumber` of `@jarenjs/core/math`; a price with its
currency sign in a fixed place stays a `$format-number` picture, as above:

```js
import { formatNumber, parseNumber } from '@jarenjs/core/math';
import { compileJsonQuery } from '@jarenjs/json';
import { compileNumberLocale, nl } from '@jarenjs/locales';

const decimalFormat = compileNumberLocale(nl).decimalFormat;
parseNumber('1.234,5', { decimalFormat });                          // 1234.5
parseNumber('3,45', { decimalFormat });                             // 3.45
parseNumber('1,2,3', { decimalFormat });                            // NaN: no Dutch reading
formatNumber(-1234.5, { decimalFormat, group: true });              // '-1.234,5'
formatNumber(3, { decimalFormat, notation: 'fixed', precision: 2 }); // '3,00'
parseNumber('3,45');                                                // 345: without a record, English

// a price: the picture compiled once, the number as the whole document
const euro = compileJsonQuery({ '$format-number': ['$', '€ #.##0,00', 'nl'] }, { decimalFormats: { nl: decimalFormat } });
euro(1234.5);                                                       // '€ 1.234,50'
euro(-0.5);                                                         // '-€ 0,50'
```

Under a record a text has one reading — the record's grouping separator
before every three digits or none at all, its decimal separator, its minus
sign, digits ASCII or its family — and anything else is `NaN`, never a
guess; what `formatNumber` writes under a pack `parseNumber` reads back
under it. [`MATH.md`](../core/docs/MATH.md) of `@jarenjs/core` states the grammar.

| Key | English | Record member |
|---|---|---|
| `number/decimal-separator` | `.` | `decimalSeparator` |
| `number/grouping-separator` | `,` | `groupingSeparator` |
| `number/minus-sign` | `-` | `minusSign` |
| `number/percent` | `%` | `percent` |
| `number/per-mille` | `‰` | `perMille` |
| `number/zero-digit` | `0` | `zeroDigit` |
| `number/exponent-separator` | `E` | `exponentSeparator` |
| `number/infinity` | `∞` | `infinity` |
| `number/nan` | `NaN` | `NaN` |
| `number/minimum-grouping-digits` | `1` | `minimumGroupingDigits`, beside the record |
| `number/secondary-grouping-size` | `3` | `secondaryGroupingSize`, where it is not 3 |

`numberMessagesEn` is the English set and the canonical key list; a key a
catalog leaves out falls back to English, and an entry that renders an
empty string is refused. `number/minimum-grouping-digits` is no character
but a count, CLDR's minimum grouping digits: the fewest digits the leftmost
group of a grouped number holds. Spanish writes 1234 but 12.345, so its pack
says 2, as do the Estonian and Hungarian ones (1234 but 12 345), and every
other shipped pack 1; `compileNumberLocale` returns it as
`minimumGroupingDigits` beside the decimal format (a decimal format record
has no member for it), for the language description `toLocaleString`
translates with (`@jarenjs/json/formula/migrate`), and refuses one that is
not a positive whole number. `number/secondary-grouping-size` is a count
too: the digits of each group left of the first, 2 in the Hindi, Bengali
and Tamil packs, which write 12,34,567 (lakh and crore), and 3 in every
other (Urdu's included: CLDR's `ur` writes 1,234,567). The record carries
it as `secondaryGroupingSize` only where it is not 3, so `formatNumber`
writes and `parseNumber` reads `'12,34,567'` under Hindi and refuses
`'1,234,567'`, `$quantity` finds such a number in text, and a language
description handed `secondaryGroupingSize` translates `toLocaleString` to a
picture that names each group's position, written in the digits of the
description's `zeroDigit` (`০` for Bengali, whose pack writes its own
digits). A size outside 1 to 9 is refused. Every pack carries CLDR's
characters as ICU 78.3 ships them, with one exception: Estonian's exponent
separator is `E`, not CLDR's `×10^`, because a decimal format's exponent
separator is one character. The picture's own syntax, `#` for an optional
digit and `;` between the positive and negative sub-pictures, is the same
in every language. Some separators are not the space they look like:
French groups with U+202F (narrow no-break space) and Russian with U+00A0,
and Russian and Arabic write the not-a-number word with U+00A0 inside it.

## What is translated, and what stays English

The rule is "everything you click is in your language, everything you
read is English":

- **Translated** — every word a person acts on or is told by the
  interface: the validator's, the forms', the contract's wire and the
  query engine's messages (this package's original scope), and the chrome
  of every published tool and component — Play, the Studio and its
  Project IDE, Data Studio and Flow Studio, mermaid, charts, rules,
  collection, the calculator, the view dialog — plus md's accessible names
  and the calendar and number language. The website's own words (its
  language switch, nav, header toggles, page headings, labels, filters,
  table headers, status lines) are the site's catalog, in the site's own
  packs.
- **English by design**, each for its reason:
  - *coded developer errors and their code tables* (`JKxxxx`, `JQxxxx`,
    `JCxxxx`, …): a developer reads them, searches them and quotes them in
    an issue; the code is the stable part, the sentence its English gloss;
  - *logs and the CLI*: an operator's tools, copied into issues and scripts;
  - *contract lint, the OpenAPI and Markdown projections, and emit's
    generated prose*: developer documents, generated to be committed;
  - *HS256 refusal reasons*: host-log only — an authentication failure must
    not explain itself to the caller;
  - *the formula translator's refusals*: they speak to the author or the
    model writing a formula, as compiler diagnostics do;
  - *strict-profile descriptions*: schema content, part of the document;
  - *every paragraph*: markdown pages, READMEs, each package's `site.md`
    card, the home page prose and its hero, template descriptions, and the
    generated benchmark and adoption sentences. On the website these
    blocks carry `lang="en" dir="ltr"`, so a screen reader pronounces them
    as English and they read left to right inside an Arabic page;
  - *data*: example and preset content, demo rows, benchmark files and
    chart definitions derived from them.

### Adding a string

A new human-language string gets a key in the catalog of whoever owns it:

- a string a **published package or component** writes goes in that
  package's English catalog (`messagesEn`, `formsMessagesEn`,
  `playMessagesEn`, `studioMessagesEn`, `mermaidMessagesEn`, …), and its
  translations go in **all 17 packs** of this package — consumers outside
  the website need them too;
- a string **only the website** writes goes in its `siteMessagesEn` and
  the site's 17 packs (`packages/website/src/lang/<code>.js`), loaded per
  language on demand.

The repository holds itself to this: `test/locales/uncataloged.test.js`
scans the rendering modules for text with words, and a string that is in
no catalog and not in its reasoned allowlist
(`test/locales/uncataloged-allowlist.json`: not-prose, developer-facing,
English-by-design-paragraph, data, proper-noun, catalog-copy) fails it with
its file, line and the fix. A catalog's own English passes only beside one
of its ids (the id, the prefix it is built from, or its last segment, within
a few tokens): the same words typed into a view that reads no catalog there
fail like new text. The parity tests (`test/locales/packs.test.js`, the
site's `site-lang.test.js`) fail until every pack carries the new key with
the English placeholders.

## Authoring a pack

A catalog is a plain flat object; each entry is either a **template
string** or a **closure**:

```js
export const xx = {
  // template string: {name} substitutes the params member 'name';
  // {{ escapes a literal brace; unknown names stay literal
  pattern: 'must match pattern "{pattern}"',

  // closure: full control, receives (params, error)
  minLength: (p) => `at least ${p.limit} character${p.limit === 1 ? '' : 's'}`,
};
```

A query error names its message the same way — a `messageId` from
`@jarenjs/json`'s `queryMessagesEn` and its `params` — so a pack renders it
too, as it renders a formula error's (`formulaMessagesEn`, the formula's id
before the sentence, a query error raised inside the formula kept whole):

```js
import { compileJsonQuery, renderQueryMessage } from '@jarenjs/json';
import { nl } from '@jarenjs/locales';

try { compileJsonQuery({ $substring: ['$.s', 1] })({ s: 5 }); }
catch (error) {
  error.reason;                   // 'expected a string, got a number'
  renderQueryMessage(error, nl);  // 'een tekst (string) verwacht, een getal gekregen'
}
```

Rules of the road:

1. **Key parity.** Cover every key of validate's `messagesEn`, every
   `form/*` key of forms' `formsMessagesEn`, every `contract/*` wire-error
   key of contract's `contractMessagesEn`, every `query/*` message of
   json's `queryMessagesEn` and every message of its `formulaMessagesEn`
   (`@jarenjs/json/formula`), every `date/*` and `format/name/*` key of
   this package's own `dateMessagesEn`, every `number/*` key of its
   `numberMessagesEn`, every `md/*` name of md's `mdMessagesEn`, plus
   `x-form/assert` and the
   `JQ2xxx` codes a `$query` assertion reports. The repo enforces
   this with tests (`test/locales/`); missing keys silently fall back to
   English.
2. **Never depend on a consumer.** A pack must stay importable without
   dragging in `@jarenjs/validate` or `@jarenjs/forms`, so that either one
   can serve any pack. The platform and `@jarenjs/core` are the only things
   a pack may reach for - core is where the shared value renderer lives, so
   a pack cannot drift from the catalog contract by re-implementing it. The
   packs quote a `const` or `enum` value with core's `formatMessageValue`,
   as the validator's English catalog does: a string in double quotes,
   anything else as JSON, a BigInt at any depth as its digits.
3. **Use `Intl`, as module-level singletons.** `Intl.PluralRules` for
   plural categories (see `nl.js`: "1 teken" / "2 tekens"),
   `Intl.NumberFormat` for `{limit}`-style numbers, `Intl.ListFormat` for
   enum lists. Construct them once at module level - catalog entries run
   on the failure path, which is cheap, but allocation discipline is the
   house rule.
4. **Bidi.** Packs targeting RTL scripts should isolate interpolated user
   values with FSI/PDI (U+2068/U+2069) so a Latin value cannot reorder
   the surrounding text. That call belongs to the pack author, not core.
   The harder rule, paid for by `ar.js`: **an ASCII comparison operator
   placed between RTL text and a number displays flipped** - the
   operator is bidi-neutral, so `>=` before a Latin-digit limit reorders
   and reads as `=<`. Never interpolate `{comparison}` as a symbol.
   Arabic therefore renders the four operators validate emits for
   `minimum`/`maximum`/`exclusiveMinimum`/`exclusiveMaximum` as whole
   **phrases** ("يجب ألا تقل القيمة عن 2" - "the value must not be less
   than 2"), and falls back for an operator it does not know to the
   symbol wrapped in a directional isolate (U+2066 … U+2069) so it at
   least still reads left-to-right inside the RTL sentence. The Urdu pack
   does the same; so must a Hebrew or Farsi one. Always eyeball the
   rendered strings - a flipped operator is silently *valid* text.
5. **Voice.** Validate keys speak about the document ("must have required
   property 'x'"); `form/*` keys speak to the person filling the field
   ("This field is required"). Keep both voices.

## Available packs

| Export | Subpath | Locale |
|--------|---------|--------|
| `ar` | `./ar` | Arabic (العربية) - RTL |
| `bn` | `./bn` | Bengali (বাংলা), Bengali digits (১২,৩৪,৫৬৭) |
| `de` | `./de` | German (Deutsch) |
| `es` | `./es` | Spanish (Español) |
| `et` | `./et` | Estonian (Eesti) |
| `fr` | `./fr` | French (Français) |
| `hi` | `./hi` | Hindi (हिन्दी) (12,34,567) |
| `hu` | `./hu` | Hungarian (Magyar) |
| `ja` | `./ja` | Japanese (日本語) |
| `ko` | `./ko` | Korean (한국어) |
| `nl` | `./nl` | Dutch (Nederlands) |
| `pt` | `./pt` | Portuguese (Português) |
| `ru` | `./ru` | Russian (Русский) |
| `ta` | `./ta` | Tamil (தமிழ்) (12,34,567) |
| `tr` | `./tr` | Turkish (Türkçe) |
| `ur` | `./ur` | Urdu (اردو) - RTL |
| `zhTW` | `./zh-tw` | Traditional Chinese, Taiwan (繁體中文) |

The named export is the locale tag camel-cased (`zhTW`), the subpath keeps
the tag itself (`@jarenjs/locales/zh-tw`).

`LOCALE_NAMES` (also its own subpath, `@jarenjs/locales/names`, which loads
no pack) lists these packs in picker order, each named in its own language,
with its tag (`code`), its named export (`pack`) and its writing direction
(`dir`, `'rtl'` for Arabic): the one list a language switch, a playground
select or an example per language derives from, so a pack added here
cannot end up without a choice.

```js
import { LOCALE_NAMES } from '@jarenjs/locales/names';
LOCALE_NAMES.map(({ code, name }) => [code, name]); // [['nl', 'Nederlands'], ['fr', 'Français'], …]
```

## Exports

Every subpath a consumer can import, derived from the manifest by
`npm run docs:derive` (`npm run docs:check` fails when the two drift):

<!--fact:exports.locales-->
| Import | Kind | Declarations |
|---|---|---|
| `@jarenjs/locales` | JavaScript | declared |
| `@jarenjs/locales/dates` | JavaScript | declared |
| `@jarenjs/locales/numbers` | JavaScript | declared |
| `@jarenjs/locales/intl-dates` | JavaScript | declared |
| `@jarenjs/locales/intl-zones` | JavaScript | declared |
| `@jarenjs/locales/names` | JavaScript | declared |
| `@jarenjs/locales/ar` | JavaScript | declared |
| `@jarenjs/locales/bn` | JavaScript | declared |
| `@jarenjs/locales/de` | JavaScript | declared |
| `@jarenjs/locales/es` | JavaScript | declared |
| `@jarenjs/locales/et` | JavaScript | declared |
| `@jarenjs/locales/fr` | JavaScript | declared |
| `@jarenjs/locales/hi` | JavaScript | declared |
| `@jarenjs/locales/hu` | JavaScript | declared |
| `@jarenjs/locales/ja` | JavaScript | declared |
| `@jarenjs/locales/ko` | JavaScript | declared |
| `@jarenjs/locales/nl` | JavaScript | declared |
| `@jarenjs/locales/pt` | JavaScript | declared |
| `@jarenjs/locales/ru` | JavaScript | declared |
| `@jarenjs/locales/ta` | JavaScript | declared |
| `@jarenjs/locales/tr` | JavaScript | declared |
| `@jarenjs/locales/ur` | JavaScript | declared |
| `@jarenjs/locales/zh-tw` | JavaScript | declared |
| `@jarenjs/locales/package.json` | metadata | — |
<!--/fact-->

Author JSON template catalogs and MessageSpec references with the
[messages pen](../linq/docs/MESSAGES-PEN.md); existing locale render functions
retain their pluralization and formatting behavior.
