//@ts-check

/**
 * @jarenjs/locales - locale packs (message catalogs) for the error
 * messages of @jarenjs/validate and @jarenjs/forms.
 *
 * Each pack is a plain flat object of message-key -> closure/template
 * entries (the catalog contract of
 * packages/validate/docs/ERROR-MESSAGES.md); compile them with
 * `compileMessageCatalog` from the consuming package. A pack holds its
 * own translations and `Intl` singletons, and imports nothing but the
 * rendering helpers of `./helpers.js` - never a consumer package, so
 * either consumer can serve any pack.
 *
 * Beside the error messages, every pack carries the accessible names
 * `@jarenjs/md` writes (`md/*`, turned into md's options by its
 * `labelsFromCatalog`) and the calendar language
 * `@jarenjs/core/dates` refuses to invent: month, weekday and meridiem
 * names, relative-time phrases and date-format display names.
 * `compileDateLocale` (`./dates`) turns a pack into the frozen record a
 * formatter and a UI read; importing that subpath directly costs no
 * `Intl` construction at all, which is what keeps server-rendered output
 * byte-stable. `createIntlDateLocale` (`./intl-dates`) is the opt-in
 * provider for hosts that want the platform's locales instead, and
 * `createIntlZoneProvider` (`./intl-zones`) is its twin one seam over:
 * the zone provider `@jarenjs/core/series` takes for a named zone, over
 * the host's ICU. It is reached only by its own subpath and an explicit
 * call, which is what keeps the default path free of `Intl` work.
 */

export { dateMessagesEn, compileDateLocale, RELATIVE_UNITS } from './dates.js';
export { numberMessagesEn, compileNumberLocale } from './numbers.js';
export { createIntlDateLocale } from './intl-dates.js';
export { LOCALE_NAMES } from './names.js';

export { ar } from './ar.js';
export { bn } from './bn.js';
export { de } from './de.js';
export { es } from './es.js';
export { et } from './et.js';
export { fr } from './fr.js';
export { hi } from './hi.js';
export { hu } from './hu.js';
export { ja } from './ja.js';
export { ko } from './ko.js';
export { nl } from './nl.js';
export { pt } from './pt.js';
export { ru } from './ru.js';
export { ta } from './ta.js';
export { tr } from './tr.js';
export { ur } from './ur.js';
export { zhTW } from './zh-tw.js';
