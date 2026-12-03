//@ts-check

/**
 * The locale packs but Dutch (fr, es, pt, de, ja, ko, zh-TW, ru, tr, ar, hi, bn, ta, ur, et, hu).
 *
 * Key parity with the built-in English catalogs is enforced HERE (by
 * test, not by imports - the packs themselves have zero dependencies),
 * together with a no-throw render sweep over every key and an
 * end-to-end `localizeErrors` pass per pack over one real compiled
 * validator result. The nl pack keeps its own suite (nl.test.js).
 */

import { describe, it } from 'node:test';
import assert from 'node:assert';

import * as locales from '@jarenjs/locales';
import {
  fr, es, pt, de, ja, ko, zhTW, ru, tr, ar, hi, bn, ta, ur, et, hu,
  LOCALE_NAMES,
  dateMessagesEn,
  compileDateLocale,
  numberMessagesEn,
} from '@jarenjs/locales';
import { compileDateFormat, parseRFC3339Parts } from '@jarenjs/core/dates';
import {
  JarenValidator,
  ValidatorOptions,
  messagesEn,
  compileMessageCatalog,
  localizeErrors,
} from '@jarenjs/validate';
import { formsMessagesEn } from '@jarenjs/forms';
import { contractMessagesEn } from '@jarenjs/contract';
import { compileJsonQuery, queryMessagesEn, renderQueryMessage } from '@jarenjs/json';
import { compileFormula, formulaMessagesEn } from '@jarenjs/json/formula';
import { compileMessageTemplate } from '@jarenjs/core/message';
import { compileMarkdown, toHtml, mdMessagesEn, labelsFromCatalog } from '@jarenjs/md';
import { playMessagesEn } from '@jarenjs/play';
import { studioMessagesEn } from '@jarenjs/studio';
import { mermaidMessagesEn } from '@jarenjs/mermaid';
import { calcMessagesEn } from '@jarenjs/calc';
import { rulesMessagesEn } from '@jarenjs/rules';
import { collectionMessagesEn } from '@jarenjs/collection';
import { chartsMessagesEn } from '@jarenjs/charts';
import { viewMessagesEn } from '@jarenjs/view';


/**
 * The date msgids take either no parameter or an absolute `{ value }`,
 * so their sample params are DERIVED from the English key set rather
 * than typed out again: a hand-copied list of a mechanical key set is a
 * list that drifts away from it.
 */
const DATE_SAMPLE_PARAMS = Object.fromEntries(
  Object.keys(dateMessagesEn).map((key) => [key, { value: 2 }]));

/** The number entries are characters and words: no parameter. */
const NUMBER_SAMPLE_PARAMS = Object.fromEntries(Object.keys(numberMessagesEn).map((key) => [key, {}]));

/**
 * The query msgids are templates over the values their English names, so
 * their sample params are DERIVED from the English placeholders: one
 * string per parameter.
 */
const QUERY_SAMPLE_PARAMS = Object.fromEntries(Object.entries(queryMessagesEn).map(([key, template]) =>
  [key, Object.fromEntries(compileMessageTemplate(template).parameters.map((name) => [name, `<${name}>`]))]));

/** The formula msgids are derived the same way. */
const FORMULA_SAMPLE_PARAMS = Object.fromEntries(Object.entries(formulaMessagesEn).map(([key, template]) =>
  [key, Object.fromEntries(compileMessageTemplate(template).parameters.map((name) => [name, `<${name}>`]))]));

/** And the components' words: a template's placeholders, or what a plural closure reads. */
const PLAY_SAMPLE_PARAMS = Object.fromEntries([playMessagesEn, studioMessagesEn, mermaidMessagesEn, calcMessagesEn,
  rulesMessagesEn, collectionMessagesEn, chartsMessagesEn, viewMessagesEn].flatMap((catalog) => Object.entries(catalog)).map(([key, template]) =>
  [key, typeof template === 'string'
    ? Object.fromEntries(compileMessageTemplate(template).parameters.map((name) => [name, `<${name}>`]))
    : { count: 2, min: 2, name: 'sum', from: '2026-01-01', to: '2026-02-01' }]));

/** So are md's accessible names. */
const MD_SAMPLE_PARAMS = Object.fromEntries(Object.entries(mdMessagesEn).map(([key, template]) =>
  [key, Object.fromEntries(compileMessageTemplate(template).parameters.map((name) => [name, `<${name}>`]))]));

/** A document that carries every accessible name md writes. */
const MD_DOCUMENT = compileMarkdown('# Intro\n\n## \n\nA claim[^1] and again[^1].\n\n<!-- pagebreak -->\n\n[^1]: The source.\n').doc;

/** @param {string} html */
const ariaLabels = (html) => [...html.matchAll(/aria-label="([^"]*)"/g)].map((match) => match[1]);

/**
 * A template that carries no words of its own (only placeholders, operator
 * names and punctuation, or the literal null) is the same in every language.
 * @param {any} template
 */
const wordless = (template) => template === 'null'
  || !/\p{L}/u.test(String(template).replace(/\{[a-z]+\}/gi, '').replace(/\$[a-z-]+/gi, ''));

/** The placeholder names of a template, sorted. @param {any} template */
const placeholders = (template) => [...compileMessageTemplate(String(template)).parameters].sort();

/** Representative params per message key, for renders and the sweep. */
const SAMPLE_PARAMS = {
  ...DATE_SAMPLE_PARAMS,
  ...NUMBER_SAMPLE_PARAMS,
  ...MD_SAMPLE_PARAMS,
  ...PLAY_SAMPLE_PARAMS,
  ...QUERY_SAMPLE_PARAMS,
  ...FORMULA_SAMPLE_PARAMS,
  type: { type: 'string' },
  required: { missingProperty: 'name' },
  minimum: { limit: 10, comparison: '>=' },
  maximum: { limit: 10, comparison: '<=' },
  exclusiveMinimum: { limit: 10, comparison: '>' },
  exclusiveMaximum: { limit: 10, comparison: '<' },
  multipleOf: { multipleOf: 5 },
  minLength: { limit: 2 },
  maxLength: { limit: 2 },
  pattern: { pattern: '^[a-z]+$' },
  additionalProperties: { additionalProperty: 'extra' },
  minProperties: { limit: 2 },
  maxProperties: { limit: 2 },
  minItems: { limit: 2 },
  maxItems: { limit: 2 },
  uniqueItems: {},
  contains: {},
  minContains: { limit: 2 },
  maxContains: { limit: 3 },
  items: {},
  allOf: {},
  anyOf: {},
  oneOf: {},
  not: {},
  format: { format: 'email' },
  contentEncoding: { encoding: 'base64' },
  contentMediaType: { mediaType: 'application/json', encoding: 'base64' },
  nullable: {},
  if: {},
  then: {},
  else: {},
  'false schema': {},
  const: { allowedValue: 'EUR' },
  enum: { allowedValues: ['a', 'b', 'c'] },
  dependentRequired: { property: 'country', missingProperty: 'zip' },
  dependencies: { property: 'country', missingProperty: 'zip' },
  unevaluatedProperties: { unevaluatedProperty: 'extra' },
  unevaluatedItems: { unevaluatedItem: 2 },
  subschema: {},
  $query: { code: 'JQ2003', docPath: '/a' },
  JQ2001: { code: 'JQ2001', docPath: '/a' },
  JQ2003: { code: 'JQ2003', docPath: '/a' },
  'app/not-json': {},
  'form/required': {},
  'form/type': { type: 'integer' },
  'form/const': { constValue: 'EUR' },
  'form/enum': { enumValues: ['a', 'b', 'c'] },
  'form/minLength': { limit: 2, len: 1 },
  'form/maxLength': { limit: 2, len: 3 },
  'form/pattern': { pattern: '^[a-z]+$' },
  'form/format': { format: 'email' },
  'form/minimum': { limit: 1 },
  'form/maximum': { limit: 9 },
  'form/exclusiveMinimum': { limit: 1 },
  'form/exclusiveMaximum': { limit: 9 },
  'form/multipleOf': { multipleOf: 3 },
  'form/minItems': { limit: 2 },
  'form/maxItems': { limit: 2 },
  'form/uniqueItems': {},
  'form/minProperties': { limit: 2 },
  'form/maxProperties': { limit: 2 },
  'x-form/assert': { pointer: '/vatId' },
  // form chrome takes no params: the accessible names of the array buttons
  'form/addItem': {},
  'form/removeItem': {},
  'form/jsonPlaceholder': {},
  'form/secretConfigured': {},
  'form/secretMissing': {},
  'form/secretClear': { label: 'API key' },
  'form/configured': {},
  'form/notConfigured': {},
  // the contract wire errors: params are protocol facts, never request
  // content (operation ids, declared limits, media types, header names)
  'contract/not-found': {},
  'contract/method-not-allowed': { allow: 'GET, PUT' },
  'contract/body-too-large': { op: 'product.save', limit: 1048576 },
  'contract/unsupported-media': { op: 'product.save', media: 'application/json' },
  'contract/malformed-json': { op: 'product.save' },
  'contract/malformed-body': { op: 'label.render' },
  'contract/invalid-input': { op: 'product.save' },
  'contract/idempotency-key-required': { op: 'product.save' },
  'contract/handler-failed': { op: 'product.save' },
  'contract/idempotency-conflict': { op: 'product.save', kind: 'in-flight' },
  'contract/invalid-output': { op: 'catalog.load' },
  'contract/malformed-path': {},
  'contract/malformed-query': {},
  'contract/not-implemented': { op: 'catalog.load' },
  'contract/precondition-failed': { op: 'product.save' },
  'contract/invalid-header': { op: 'catalog.load', header: 'x-shop-tenant' },
  'contract/handler-error': { op: 'product.save', code: 'conflict' },
  'contract/client-invalid-input': { op: 'product.save' },
  'contract/network': { op: 'catalog.load', name: 'TypeError' },
  'contract/cancelled': { op: 'catalog.load' },
  'contract/invalid-response': { op: 'catalog.load' },
  'contract/key-storage-failed': { op: 'product.save' },
  'contract/undeclared-response': { op: 'catalog.load', status: 418 },
  'contract/not-a-contract': { id: 'shop' },
  'contract/incompatible': { id: 'shop', server: '5', client: '3' },
  'contract/host-failed': { op: 'catalog.load' },
  'contract/refused': { op: 'catalog.load', status: 403 },
  'contract/negotiation-refused': { id: 'shop', status: 401 },
  'contract/local-handler-failed': { op: 'catalog.load' },
  'contract/unknown-operation': {},
  'contract/port-timeout': { op: 'data.rows', ms: 15000 },
  'contract/malformed-frame': { op: 'data.rows' },
  'contract/channel-closed': { op: 'data.rows' },
  'contract/not-a-stream': { op: 'catalog.live' },
  'contract/invalid-snapshot': { op: 'catalog.live' },
  'contract/seq-regression': { op: 'catalog.live' },
  'contract/stream-error': { op: 'catalog.live', code: 'server-shutdown' },
  'contract/heartbeat-missed': { op: 'catalog.live', ms: 30000 },
  'contract/slow-consumer': { op: 'catalog.live' },
  'contract/reconnect-exhausted': { op: 'catalog.live', attempts: 3, lastCode: 'JC2051' },
};

/**
 * Per-pack demonstration renders: the plural pair (or the counter form
 * for Japanese), a type name, the required property, the document-voice
 * minLength/minimum a real validator produces, the enum-list connector
 * word of the pack's Intl.ListFormat, and the calendar language - a
 * pattern through the pack's own month and weekday names, both relative
 * directions and a translated format name.
 */
const PACKS = [
  {
    code: 'fr', pack: fr,
    singular: 'Doit contenir au moins 1 caractère (actuellement 0)',
    plural: 'Doit contenir au moins 8 caractères (actuellement 3)',
    type: 'doit être un nombre entier',
    required: "doit contenir la propriété obligatoire 'name'",
    minLength: 'ne doit pas contenir moins de 2 caractères',
    minimum: 'doit être >= 18',
    enumConnector: / ou /,
    dates: {
      long: 'dimanche 5 juillet 2026', short: 'dim. 5 juil.',
      past3days: 'il y a 3 jours', future21months: 'dans 21 mois',
      yesterday: 'hier', dateTime: 'date et heure',
    },
  },
  {
    code: 'es', pack: es,
    singular: 'Debe tener al menos 1 carácter (actualmente 0)',
    plural: 'Debe tener al menos 8 caracteres (actualmente 3)',
    type: 'debe ser un número entero',
    required: "debe tener la propiedad obligatoria 'name'",
    minLength: 'no debe tener menos de 2 caracteres',
    minimum: 'debe ser >= 18',
    enumConnector: / o /,
    dates: {
      long: 'domingo 5 julio 2026', short: 'dom 5 jul',
      past3days: 'hace 3 días', future21months: 'dentro de 21 meses',
      yesterday: 'ayer', dateTime: 'fecha y hora',
    },
  },
  {
    code: 'pt', pack: pt,
    singular: 'Deve ter pelo menos 1 caractere (atualmente 0)',
    plural: 'Deve ter pelo menos 8 caracteres (atualmente 3)',
    type: 'deve ser um número inteiro',
    required: "deve ter a propriedade obrigatória 'name'",
    minLength: 'não deve ter menos de 2 caracteres',
    minimum: 'deve ser >= 18',
    enumConnector: / ou /,
    dates: {
      long: 'domingo 5 julho 2026', short: 'dom. 5 jul.',
      past3days: 'há 3 dias', future21months: 'dentro de 21 meses',
      yesterday: 'ontem', dateTime: 'data e hora',
    },
  },
  {
    code: 'de', pack: de,
    singular: 'Muss mindestens 1 Zeichen enthalten (derzeit 0)',
    plural: 'Muss mindestens 8 Zeichen enthalten (derzeit 3)',
    type: 'muss eine ganze Zahl sein',
    required: "muss die Pflichteigenschaft 'name' enthalten",
    minLength: 'darf nicht weniger als 2 Zeichen enthalten',
    minimum: 'muss >= 18 sein',
    enumConnector: / oder /,
    dates: {
      long: 'Sonntag 5 Juli 2026', short: 'So 5 Jul',
      past3days: 'vor 3 Tagen', future21months: 'in 21 Monaten',
      yesterday: 'gestern', dateTime: 'Datum und Uhrzeit',
    },
  },
  {
    code: 'ja', pack: ja,
    singular: '1 文字以上で入力してください（現在 0 文字）',
    plural: '8 文字以上で入力してください（現在 3 文字）',
    type: '整数でなければなりません',
    required: "必須プロパティ 'name' が必要です",
    minLength: '2 文字以上でなければなりません',
    minimum: '>= 18 でなければなりません',
    enumConnector: /または/,
    dates: {
      long: '日曜日 5 7月 2026', short: '日 5 7月',
      past3days: '3 日前', future21months: '21 か月後',
      yesterday: '昨日', dateTime: '日時',
    },
  },
  {
    code: 'ko', pack: ko,
    singular: '1자 이상 입력해야 합니다 (현재 0자)',
    plural: '8자 이상 입력해야 합니다 (현재 3자)',
    type: '정수 유형이어야 합니다',
    required: "필수 속성 'name'이(가) 필요합니다",
    minLength: '2자 이상이어야 합니다',
    minimum: '>= 18 이어야 합니다',
    enumConnector: /또는/,
    dates: {
      long: '일요일 5 7월 2026', short: '일 5 7월',
      past3days: '3일 전', future21months: '21개월 후',
      yesterday: '어제', dateTime: '날짜 및 시간',
    },
  },
  {
    code: 'zh-TW', pack: zhTW,
    singular: '至少需要 1 個字元（目前 0 個）',
    plural: '至少需要 8 個字元（目前 3 個）',
    type: '必須是整數',
    required: "必須包含必要屬性 'name'",
    minLength: '不得少於 2 個字元',
    minimum: '必須 >= 18',
    enumConnector: /或/,
    dates: {
      long: '星期日 5 7月 2026', short: '週日 5 7月',
      past3days: '3 天前', future21months: '21 個月後',
      yesterday: '昨天', dateTime: '日期與時間',
    },
  },
  {
    // the 'one' category recurs at 21, 31, ... - the genitive pair must
    // follow it, not `count === 1` (the 21-символа case)
    code: 'ru', pack: ru,
    singular: 'Должно содержать не менее 1 символа (сейчас 0)',
    plural: 'Должно содержать не менее 8 символов (сейчас 3)',
    type: 'должно быть целым числом',
    required: "должно содержать обязательное свойство 'name'",
    minLength: 'не должно содержать менее 2 символов',
    minimum: 'должно быть >= 18',
    enumConnector: / или /,
    dates: {
      long: 'воскресенье 5 июля 2026', short: 'вс 5 июл.',
      past3days: '3 дня назад', future21months: 'через 21 месяц',
      yesterday: 'вчера', dateTime: 'дата и время',
    },
  },
  {
    code: 'tr', pack: tr,
    singular: 'En az 1 karakter içermelidir (şu an 0)',
    plural: 'En az 8 karakter içermelidir (şu an 3)',
    type: 'tam sayı olmalıdır',
    required: "zorunlu 'name' özelliğini içermelidir",
    minLength: 'en az 2 karakter içermelidir',
    minimum: '>= 18 olmalıdır',
    enumConnector: / veya /,
    dates: {
      long: 'Pazar 5 Temmuz 2026', short: 'Paz 5 Tem',
      past3days: '3 gün önce', future21months: '21 ay sonra',
      yesterday: 'dün', dateTime: 'tarih ve saat',
    },
  },
  {
    code: 'ar', pack: ar,
    singular: 'يجب ألا يقل عدد الأحرف عن 1 (حاليًا 0)',
    plural: 'يجب ألا يقل عدد الأحرف عن 8 (حاليًا 3)',
    type: 'يجب أن تكون القيمة من نوع عدد صحيح',
    required: "يجب أن تحتوي على الخاصية الإلزامية 'name'",
    minLength: 'يجب ألا يقل عدد الأحرف عن 2',
    // in words, not '>= 18': a neutral ASCII operator inside RTL text
    // renders reordered ("=<"), flipping the comparison visually
    minimum: 'يجب ألا تقل القيمة عن 18',
    enumConnector: / أو /,
    dates: {
      long: 'الأحد 5 يوليو 2026', short: 'الأحد 5 يوليو',
      past3days: 'قبل 3 أيام', future21months: 'خلال 21 شهرًا',
      yesterday: 'أمس', dateTime: 'تاريخ ووقت',
    },
  },
  {
    code: 'hi', pack: hi,
    singular: 'कम से कम 1 वर्ण होना चाहिए (अभी 0)',
    plural: 'कम से कम 8 वर्ण होने चाहिए (अभी 3)',
    type: 'पूर्णांक होना चाहिए',
    required: "आवश्यक प्रॉपर्टी 'name' होनी चाहिए",
    minLength: '2 वर्णों से कम नहीं होने चाहिए',
    minimum: '>= 18 होना चाहिए',
    enumConnector: / या /,
    dates: {
      long: 'रविवार 5 जुलाई 2026', short: 'रवि 5 जुल॰',
      past3days: '3 दिन पहले', future21months: '21 माह में',
      yesterday: 'कल', dateTime: 'दिनांक और समय',
    },
  },
  {
    code: 'bn', pack: bn,
    // Bengali keeps the noun unmarked after a numeral: one form for both
    singular: 'কমপক্ষে 1 অক্ষর হতে হবে (এখন 0)',
    plural: 'কমপক্ষে 8 অক্ষর হতে হবে (এখন 3)',
    type: 'পূর্ণসংখ্যা হতে হবে',
    required: "আবশ্যক প্রপার্টি 'name' থাকতে হবে",
    minLength: '2 অক্ষরের কম হওয়া চলবে না',
    minimum: '>= 18 হতে হবে',
    enumConnector: / বা /,
    dates: {
      long: 'রবিবার 5 জুলাই 2026', short: 'রবি 5 জুল',
      past3days: '3 দিন আগে', future21months: '21 মাস পরে',
      yesterday: 'গতকাল', dateTime: 'তারিখ ও সময়',
    },
  },
  {
    code: 'ta', pack: ta,
    singular: 'குறைந்தது 1 எழுத்து இருக்க வேண்டும் (தற்போது 0)',
    plural: 'குறைந்தது 8 எழுத்துகள் இருக்க வேண்டும் (தற்போது 3)',
    type: 'முழு எண் ஆக இருக்க வேண்டும்',
    required: "தேவையான பண்பு 'name' இருக்க வேண்டும்",
    minLength: '2 எழுத்துகளை விடக் குறைவாக இருக்கக் கூடாது',
    minimum: '>= 18 ஆக இருக்க வேண்டும்',
    enumConnector: / அல்லது /,
    dates: {
      long: 'ஞாயிறு 5 ஜூலை 2026', short: 'ஞாயி. 5 ஜூலை',
      past3days: '3 நாட்களுக்கு முன்', future21months: '21 மாதங்களில்',
      yesterday: 'நேற்று', dateTime: 'தேதி மற்றும் நேரம்',
    },
  },
  {
    code: 'ur', pack: ur,
    singular: 'کم از کم 1 حرف ہونا چاہیے (فی الحال 0)',
    plural: 'کم از کم 8 حروف ہونے چاہییں (فی الحال 3)',
    type: 'صحیح عدد ہونا چاہیے',
    required: "لازمی پراپرٹی 'name' ہونی چاہیے",
    minLength: 'حروف کی تعداد 2 سے کم نہیں ہونی چاہیے',
    // in words, as Arabic: an ASCII operator inside RTL text reorders
    minimum: 'قدر 18 یا اس سے زیادہ ہونی چاہیے',
    enumConnector: / یا /,
    dates: {
      long: 'اتوار 5 جولائی 2026', short: 'اتوار 5 جولائی',
      past3days: '3 دن پہلے', future21months: '21 مہینے میں',
      yesterday: 'گزشتہ کل', dateTime: 'تاریخ اور وقت',
    },
  },
  {
    code: 'et', pack: et,
    singular: 'Vaja on vähemalt 1 märk (praegu 0)',
    plural: 'Vaja on vähemalt 8 märki (praegu 3)',
    type: 'peab olema täisarv',
    required: "peab sisaldama kohustuslikku omadust 'name'",
    minLength: 'ei tohi olla lühem kui 2 märki',
    minimum: 'peab olema >= 18',
    enumConnector: / või /,
    dates: {
      long: 'pühapäev 5 juuli 2026', short: 'P 5 juuli',
      past3days: '3 päeva eest', future21months: '21 kuu pärast',
      yesterday: 'eile', dateTime: 'kuupäev ja kellaaeg',
    },
  },
  {
    code: 'hu', pack: hu,
    // Hungarian keeps the noun singular after a numeral
    singular: 'Legalább 1 karakter hosszú legyen (jelenleg 0)',
    plural: 'Legalább 8 karakter hosszú legyen (jelenleg 3)',
    type: 'egész szám típusúnak kell lennie',
    required: "tartalmaznia kell a kötelező 'name' tulajdonságot",
    minLength: 'nem lehet rövidebb 2 karakternél',
    minimum: '>= 18 értékűnek kell lennie',
    enumConnector: / vagy /,
    dates: {
      long: 'vasárnap 5 július 2026', short: 'V 5 júl.',
      past3days: '3 nappal ezelőtt', future21months: '21 hónap múlva',
      yesterday: 'tegnap', dateTime: 'dátum és idő',
    },
  },
];

/** Every pack the package ships, by its tag, in picker order. @type {Record<string, any>} */
const ALL = Object.fromEntries(LOCALE_NAMES.map(({ code, pack }) => [code, /** @type {any} */ (locales)[pack]]));

/** 2026-07-05 is a Sunday, so weekday index 0 renders too. */
const SUNDAY = parseRFC3339Parts('2026-07-05T14:30:05Z');

describe('@jarenjs/locales — the entity-tag precondition (JC2014)', () => {
  it('names neither header in any language: one code answers a failed If-Match and a matching If-None-Match', () => {
    assert.strictEqual(contractMessagesEn['contract/precondition-failed'],
      'the entity-tag precondition of operation {op} failed');
    for (const [code, pack] of Object.entries(ALL)) {
      const text = /** @type {string} */ (/** @type {any} */ (pack)['contract/precondition-failed']);
      assert.ok(!/If-(None-)?Match/.test(text), `${code}: ${text}`);
      assert.ok(text.includes('{op}'), `${code}: ${text}`);
    }
  });
});

describe('@jarenjs/locales — the failures that name what the instance needed', () => {
  const jaren = new JarenValidator({ collectErrors: true });
  const values = jaren.compile({
    type: 'object',
    properties: { c: { const: 'EUR' }, e: { enum: ['a', 'b'] }, t: { prefixItems: [{}], unevaluatedItems: false } },
    dependentRequired: { c: ['zip'] },
  });
  // a failure elsewhere in the object would leave its members unevaluated
  const members = jaren.compile({ properties: { a: {} }, unevaluatedProperties: false });
  const validate = () => [...values({ c: 'USD', e: 'x', t: [1, 2] }).errors, ...members({ a: 1, extra: 1 }).errors];
  /** The words each failure must carry, in every language. */
  const named = {
    const: ['"EUR"'],
    enum: ['"a"', '"b"'],
    dependentRequired: ['zip', 'c'],
    unevaluatedProperties: ['extra'],
    unevaluatedItems: ['1'],
  };
  const english = Object.fromEntries(validate().map((/** @type {any} */ e) => [e.keyword, e.message]));
  let descent;
  try { compileJsonQuery({ $count: '$..*' }, { limits: { descentDepth: 5 } })([[[[[[[0]]]]]]]); }
  catch (thrown) { descent = thrown; }

  for (const [code, pack] of Object.entries(ALL)) {
    it(`${code} renders each in its language, naming what the English names`, () => {
      const errors = validate();
      localizeErrors(errors, compileMessageCatalog(pack));
      const messages = Object.fromEntries(errors.map((/** @type {any} */ e) => [e.keyword, e.message]));
      for (const [keyword, words] of Object.entries(named)) {
        assert.notStrictEqual(messages[keyword], english[keyword], `${code} ${keyword} renders its own words`);
        for (const word of words) assert.ok(messages[keyword].includes(word), `${code} ${keyword}: ${messages[keyword]} names ${word}`);
      }
      assert.notStrictEqual(compileMessageCatalog(pack).subschema({}), messagesEn.subschema, `${code} subschema`);
      const rendered = renderQueryMessage(descent, pack);
      assert.strictEqual(rendered, String(pack['query/descent-limit']).replace('{limit}', '5'));
      assert.notStrictEqual(rendered, descent.reason, `${code} renders the descent bound in its own words`);
    });

    it(`${code} names a BigInt constant, index 0 and the empty member name`, () => {
      const compiled = compileMessageCatalog(pack);
      assert.ok(compiled.const({ allowedValue: 10n }).includes('10'), `${code} const`);
      assert.ok(compiled.enum({ allowedValues: [10n, [20n]] }).includes('["20"]'), `${code} enum`);
      assert.notStrictEqual(compiled.unevaluatedItems({ unevaluatedItem: 0 }), compiled.unevaluatedItems({}), `${code} index 0`);
      assert.notStrictEqual(compiled.unevaluatedProperties({ unevaluatedProperty: '' }), compiled.unevaluatedProperties({}), `${code} ''`);
      assert.notStrictEqual(compiled.dependentRequired({ property: '', missingProperty: '' }), compiled.dependentRequired({}), `${code} ''`);
      assert.strictEqual(compiled.dependencies({ property: 'a', missingProperty: 'b' }), compiled.dependentRequired({ property: 'a', missingProperty: 'b' }));
      assert.ok(compiled.required({ missingProperty: '' }).includes("''"), `${code} required ''`);
      assert.notStrictEqual(compiled.required({ missingProperty: '' }), compiled.required({}), `${code} required ''`);
      assert.ok(compiled.additionalProperties({ additionalProperty: '' }).includes("''"), `${code} additionalProperties ''`);
      assert.notStrictEqual(compiled.additionalProperties({ additionalProperty: '' }), compiled.additionalProperties({}), `${code} additionalProperties ''`);
      // a structured value quotes as the English catalog does, a nested BigInt as its digits
      assert.ok(compiled.const({ allowedValue: { a: 10n } }).includes('{"a":"10"}'), `${code} const object`);
      assert.ok(compiled.enum({ allowedValues: ['EUR', [1, 20n]] }).includes('"EUR"'), `${code} enum string`);
      assert.ok(compiled.enum({ allowedValues: ['EUR', [1, 20n]] }).includes('[1,"20"]'), `${code} enum array`);
    });

    it(`${code} names the contains bound, the encoding, the media type and a forbidden null in its language`, () => {
      const compiled = compileMessageCatalog(pack);
      const english = compileMessageCatalog(messagesEn);
      const cases = [
        ['minContains', { limit: 7 }, ['7']],
        ['maxContains', { limit: 7 }, ['7']],
        ['contentEncoding', { encoding: 'base64' }, ['base64']],
        ['contentMediaType', { mediaType: 'application/json' }, ['application/json']],
        ['contentMediaType', { mediaType: 'application/json', encoding: 'base64' }, ['application/json', 'base64']],
        ['nullable', {}, []],
      ];
      for (const [key, params, words] of cases) {
        const text = compiled[/** @type {string} */ (key)](params);
        assert.notStrictEqual(text, english[/** @type {string} */ (key)](params), `${code} ${key} renders its own words`);
        for (const word of /** @type {string[]} */ (words)) assert.ok(text.includes(word), `${code} ${key}: ${text} names ${word}`);
      }
      assert.notStrictEqual(compiled.contentMediaType({ mediaType: 'application/json', encoding: 'base64' }), compiled.contentMediaType({ mediaType: 'application/json' }), `${code} names the encoding`);
    });
  }
});

describe('@jarenjs/locales packs', () => {
  it('demonstrates every pack but the Dutch one, which has its own file', () => {
    const shown = PACKS.map(({ code }) => code.toLowerCase()).sort();
    const listed = LOCALE_NAMES.map(({ code }) => code).filter(code => code !== 'nl').sort();
    assert.deepStrictEqual(shown, listed);
  });

  for (const { code, pack, ...expected } of PACKS) {
    const compiled = compileMessageCatalog(pack);

    describe(code, () => {
      it('has key parity with the built-in English catalogs', () => {
        const keys = new Set(Object.keys(pack));
        for (const key of Object.keys(messagesEn)) {
          assert.ok(keys.has(key), `${code} is missing validate key '${key}'`);
        }
        for (const key of Object.keys(formsMessagesEn)) {
          assert.ok(keys.has(key), `${code} is missing forms key '${key}'`);
        }
        for (const key of Object.keys(contractMessagesEn)) {
          assert.ok(keys.has(key), `${code} is missing contract key '${key}'`);
        }
        for (const key of Object.keys(dateMessagesEn)) {
          assert.ok(keys.has(key), `${code} is missing date key '${key}'`);
        }
        for (const key of Object.keys(numberMessagesEn)) {
          assert.ok(keys.has(key), `${code} is missing number key '${key}'`);
        }
        for (const key of Object.keys(queryMessagesEn)) {
          assert.ok(keys.has(key), `${code} is missing query key '${key}'`);
          assert.deepStrictEqual(placeholders(pack[key]), placeholders(queryMessagesEn[key]), `${code} ${key} placeholders`);
        }
        for (const key of Object.keys(formulaMessagesEn)) {
          assert.ok(keys.has(key), `${code} is missing formula key '${key}'`);
          assert.deepStrictEqual(placeholders(pack[key]), placeholders(formulaMessagesEn[key]), `${code} ${key} placeholders`);
        }
        for (const key of Object.keys(mdMessagesEn)) {
          assert.ok(keys.has(key), `${code} is missing md key '${key}'`);
          assert.deepStrictEqual(placeholders(pack[key]), placeholders(mdMessagesEn[key]), `${code} ${key} placeholders`);
        }
        assert.ok(keys.has('x-form/assert'));
      });

      it('renders a query error in its language, the item it met included', () => {
        let error;
        try { compileJsonQuery({ $substring: ['$.s', 1] })({ s: 5 }); }
        catch (thrown) { error = thrown; }
        const rendered = renderQueryMessage(error, pack);
        assert.strictEqual(rendered, String(pack['query/expected-string']).replace('{got}', String(pack['query/item/number'])));
        assert.notStrictEqual(rendered, error.reason, `${code} renders its own words`);
      });

      it('translates every query and formula message that carries words, copying none from English', () => {
        const copied = [...Object.entries(queryMessagesEn), ...Object.entries(formulaMessagesEn)]
          .filter(([key, english]) => !wordless(english) && pack[key] === english).map(([key]) => key);
        assert.deepStrictEqual(copied, []);
      });

      it('renders a formula error in its language, a query error raised inside the formula included', () => {
        let own;
        try { compileFormula({ $formula: '1', id: 'price', revision: '1', expression: 1, helpers: [{ name: 'round2', version: '1' }] }); }
        catch (thrown) { own = thrown; }
        const rendered = renderQueryMessage(own, pack);
        assert.strictEqual(rendered, String(pack['query/formula/helper-missing']).replace('{formulaId}', 'price').replace('{name}', 'round2').replace('{version}', '1'));
        assert.notStrictEqual(rendered, own.reason, `${code} renders its own words`);
        let inner;
        try { compileFormula({ $formula: '1', id: 'f', revision: '1', expression: { $substring: ['$.s', 1] } }).evaluate({ s: 5 }); }
        catch (thrown) { inner = thrown; }
        const message = String(pack['query/expected-string']).replace('{got}', String(pack['query/item/number']));
        assert.strictEqual(renderQueryMessage(inner, pack), String(pack['query/formula/query']).replace('{formulaId}', 'f').replace('{message}', message));
      });

      it('renders the demonstration samples', () => {
        assert.strictEqual(compiled['form/minLength']({ limit: 1, len: 0 }), expected.singular);
        assert.strictEqual(compiled['form/minLength']({ limit: 8, len: 3 }), expected.plural);
        assert.strictEqual(compiled.type({ type: 'integer' }), expected.type);
        assert.strictEqual(compiled.required({ missingProperty: 'name' }), expected.required);
        assert.match(compiled['form/enum']({ enumValues: ['a', 'b', 'c'] }), expected.enumConnector,
          `${code} enum list renders through the pack's disjunction`);
      });

      it('localizes a real compiled-validator result end to end', () => {
        const jaren = new JarenValidator(new ValidatorOptions({ collectErrors: true }));
        const validate = jaren.compile({
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string', minLength: 2 },
            age: { type: 'integer', minimum: 18 },
          },
        });

        const result = validate({ name: 'x', age: 7 });
        assert.strictEqual(result.valid, false);
        localizeErrors(result.errors, compiled);
        assert.strictEqual(
          result.errors.find(e => e.keyword === 'minLength').message, expected.minLength);
        assert.strictEqual(
          result.errors.find(e => e.keyword === 'minimum').message, expected.minimum);
      });

      it('renders its calendar language', () => {
        const dates = compileDateLocale(pack);
        assert.strictEqual(
          compileDateFormat('EEEE d MMMM yyyy', dates.names)(SUNDAY), expected.dates.long);
        assert.strictEqual(
          compileDateFormat('EEE d MMM', dates.names)(SUNDAY), expected.dates.short);
        assert.strictEqual(dates.relative(-3, 'day'), expected.dates.past3days);
        assert.strictEqual(dates.relative(21, 'month'), expected.dates.future21months);
        assert.strictEqual(dates.relative(-1, 'day', { numeric: 'auto' }), expected.dates.yesterday);
        assert.strictEqual(dates.formatName('date-time'), expected.dates.dateTime);
      });

      it('names what md writes in its language, every name its own', () => {
        const options = { headingIds: true, headingAnchors: true };
        const english = ariaLabels(toHtml(MD_DOCUMENT, options));
        const names = ariaLabels(toHtml(MD_DOCUMENT, { ...options, ...labelsFromCatalog(pack) }));
        assert.strictEqual(names.length, english.length);
        for (let i = 0; i < names.length; i++) {
          assert.notStrictEqual(names[i], english[i], `${code} copies '${english[i]}' from English`);
          assert.doesNotMatch(names[i], /\{[a-z]+\}/, `${code} left a placeholder in '${names[i]}'`);
        }
        assert.ok(names[0].includes('Intro'), `${code} drops the heading's text: '${names[0]}'`);
        assert.ok(names.at(-1).includes('2'), `${code} drops the occurrence: '${names.at(-1)}'`);
      });

      it('every entry renders without throwing (no-throw sweep)', () => {
        for (const key of Object.keys(pack)) {
          const params = SAMPLE_PARAMS[key];
          assert.ok(params !== undefined, `no sample params for '${key}' - extend the fixture`);
          const message = compiled[key](params);
          assert.strictEqual(typeof message, 'string');
          assert.ok(message.length > 0, `'${key}' rendered an empty string`);
        }
      });
    });
  }

  it('arabic renders known comparisons as phrases and isolates unknown symbols', () => {
    const compiled = compileMessageCatalog(ar);
    assert.strictEqual(compiled.maximum({ comparison: '<=', limit: 9 }),
      'يجب ألا تزيد القيمة عن 9');
    assert.strictEqual(compiled.exclusiveMinimum({ comparison: '>', limit: 0 }),
      'يجب أن تكون القيمة أكبر من 0');
    // an operator outside the four known ones keeps its symbol, wrapped
    // in a first-strong-isolate so it cannot visually flip
    assert.match(compiled.minimum({ comparison: '≥', limit: 5 }),
      /⁦≥ 5⁩/);
  });

  it('arabic isolates the Latin values of a query message, every isolate closed', () => {
    for (const [key, template] of Object.entries(ar)) {
      if (!key.startsWith('query/')) continue;
      const text = String(template);
      assert.strictEqual(text.split('\u2068').length, text.split('\u2069').length, `${key} closes every isolate`);
    }
    let error;
    try { compileJsonQuery({ $last: '$.a' }); }
    catch (thrown) { error = thrown; }
    const rendered = renderQueryMessage(error, ar);
    assert.match(rendered, /\u2068'\$last'\u2069/, 'the operator the writer typed is isolated');
    assert.match(rendered, /\u2068\$head\u2069/, 'so is each operator the hint names');
    // a value the error met is quoted Latin text, isolated as every other value is
    let met;
    try { compileJsonQuery({ $year: '$.d' })({ d: 'not a date' }); }
    catch (thrown) { met = thrown; }
    assert.match(renderQueryMessage(met, ar), /\u2068"not a date"\u2069/);
  });

  it("russian genitive follows CLDR's recurring 'one' category (21, 22, 25)", () => {
    const compiled = compileMessageCatalog(ru);
    assert.strictEqual(compiled.minLength({ limit: 21 }),
      'не должно содержать менее 21 символа');
    assert.strictEqual(compiled.minLength({ limit: 22 }),
      'не должно содержать менее 22 символов');
    assert.strictEqual(compiled.minLength({ limit: 25 }),
      'не должно содержать менее 25 символов');
  });
});

describe('@jarenjs/locales — a query message names the operators its English names, no other', () => {
  /** Every `$name` token of a template. @param {unknown} template */
  const tokens = (template) => String(template).match(/\$[A-Za-z][\w-]*/g) ?? [];
  /** The operator names the English query and formula messages use. */
  const known = new Set([...Object.values(queryMessagesEn), ...Object.values(formulaMessagesEn)].flatMap(tokens));
  /**
   * The operator a token names: a pack may join a word to it with a hyphen
   * ('$orderby-Schlüssel'), so the token is cut back on hyphens until it is
   * a known name. @param {string} token
   */
  const operator = (token) => {
    let name = token;
    while (!known.has(name) && name.includes('-')) name = name.slice(0, name.lastIndexOf('-'));
    return name;
  };
  /** @param {unknown} template */
  const operators = (template) => [...new Set(tokens(template).map(operator))].sort();
  const all = ALL;

  for (const [code, pack] of Object.entries(all)) {
    it(`${code} names the same operators as each English query and formula message`, () => {
      for (const catalog of [queryMessagesEn, formulaMessagesEn]) {
        for (const [key, template] of Object.entries(catalog)) {
          assert.deepStrictEqual(operators(pack[key]), operators(template), `${code} ${key}`);
        }
      }
    });
  }

  it('an empty match in $tokenize names no other operator, in any language', () => {
    let error;
    try { compileJsonQuery({ $tokenize: ['$.s', 'x*'] })({ s: 'abc' }); }
    catch (thrown) { error = thrown; }
    assert.strictEqual(error?.messageId, 'query/replace-empty-match');
    for (const [code, pack] of Object.entries(all)) {
      const rendered = renderQueryMessage(error, pack);
      assert.ok(rendered.includes('x*'), `${code} names the pattern: ${rendered}`);
      assert.ok(!rendered.includes('$replace'), `${code} names no $replace: ${rendered}`);
    }
  });
});

/** Every published component whose words a pack carries, with its English catalog and renderer. */
const COMPONENT_CATALOGS = Object.entries({
  '@jarenjs/play': ['playMessagesEn', 'playText'],
  '@jarenjs/studio': ['studioMessagesEn', 'studioText'],
  '@jarenjs/mermaid': ['mermaidMessagesEn', 'mermaidText'],
  '@jarenjs/calc': ['calcMessagesEn', 'calcText'],
  '@jarenjs/rules': ['rulesMessagesEn', 'rulesText'],
  '@jarenjs/collection': ['collectionMessagesEn', 'collectionText'],
  '@jarenjs/charts': ['chartsMessagesEn', 'chartsText'],
  '@jarenjs/view': ['viewMessagesEn', 'viewText'],
});

describe("@jarenjs/locales — the components' words", () => {
  const all = ALL;
  /** The params a closure entry may read: a count, a bound, a name, a date span. */
  const CLOSURE_PARAMS = { count: 2, min: 2, name: 'sum', from: '2026-01-01', to: '2026-02-01' };
  for (const [code, pack] of Object.entries(all)) {
    for (const [specifier, [catalogName, textName]] of COMPONENT_CATALOGS) {
      it(`${code} carries every ${specifier} message, with the English placeholders, and renders each`, async () => {
        const component = await import(specifier);
        const catalog = /** @type {Record<string, any>} */ (component[catalogName]);
        const t = component[textName](compileMessageCatalog(pack));
        for (const [key, english] of Object.entries(catalog)) {
          assert.ok(Object.hasOwn(pack, key), `${code} is missing ${specifier} key '${key}'`);
          if (typeof english === 'string') {
            assert.strictEqual(typeof pack[key], 'string', `${code} ${key} is a template, as the English is`);
            assert.deepStrictEqual(placeholders(pack[key]), placeholders(english), `${code} ${key} placeholders`);
            // the `$` tokens (operators, $id) stay as the English writes them;
            // a pack may join a word to one with a hyphen ('$query-Operator')
            const own = (/** @type {unknown} */ text) => (String(text).match(/\$[A-Za-z][\w-]*/g) ?? [])
              .map((token) => (english.includes(token) ? token : token.replace(/-[^-]*$/, ''))).sort();
            assert.deepStrictEqual(own(pack[key]), own(english), `${code} ${key} keeps its $ tokens`);
          }
          const params = typeof english === 'string'
            ? Object.fromEntries(placeholders(english).map((name) => [name, `<${name}>`]))
            : CLOSURE_PARAMS;
          const rendered = t(/** @type {any} */ (key), params);
          assert.strictEqual(typeof rendered, 'string');
          assert.ok(rendered.length > 0, `${code} ${key} renders`);
          if (typeof english !== 'string') {
            // every count from 3 up is written out; Arabic says one and two in the noun itself
            for (const count of [3, 5, 11, 21, 101]) {
              assert.match(t(/** @type {any} */ (key), { ...CLOSURE_PARAMS, count, min: count }), new RegExp(String(count)), `${code} ${key} names ${count}`);
            }
          }
        }
      });
    }
  }
});
