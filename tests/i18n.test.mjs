import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  t,
  LOCALES_DIR,
  availableLanguages,
  languageCodes,
  normalizeLanguage,
  detectLanguageFromTelegram,
  defaultLanguage,
  getLanguageMeta,
  getMessages,
  reloadLocales,
} from '../src/i18n/index.mjs';
import { openDatabase } from '../src/db/database.mjs';
import { Settings, parseSettingValue, describeSettingValue, SETTING_SCHEMA } from '../src/core/settings.mjs';
import { upsertUser, getUser, getUserLanguage, resolveUserLanguage, setUserLanguage } from '../src/core/users.mjs';
import { userMessageFor, ERROR_DEFS } from '../src/core/errors.mjs';
import { buildCaption } from '../src/download/deliver.mjs';
import * as texts from '../src/bot/texts.mjs';
import * as kb from '../src/bot/keyboards.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const localeFiles = fs
  .readdirSync(LOCALES_DIR)
  .filter((f) => f.endsWith('.json'))
  .map((f) => path.join(LOCALES_DIR, f));

function placeholders(str) {
  return [...String(str).matchAll(/\{(\w+)\}/g)].map((m) => m[1]).sort();
}

test('locale catalog ships ar, en, ru, zh and every file has meta', () => {
  const codes = languageCodes();
  for (const code of ['ar', 'en', 'ru', 'zh']) assert.ok(codes.includes(code), `missing locale ${code}`);
  assert.equal(defaultLanguage(), 'en');
  const en = getLanguageMeta('en');
  assert.equal(en.nativeName, 'English');
  assert.equal(getLanguageMeta('de'), null);
});

test('all locale files share the exact same keys, non-empty values and placeholders', () => {
  const reference = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, 'ar.json'), 'utf8'));
  const baseKeys = Object.keys(reference).filter((k) => k !== '_meta');
  assert.ok(baseKeys.length > 200, 'expected a substantial translation catalog');
  for (const file of localeFiles) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const keys = Object.keys(data).filter((k) => k !== '_meta');
    const label = path.basename(file);
    const missing = baseKeys.filter((k) => !(k in data));
    const extra = keys.filter((k) => !(k in reference));
    assert.deepEqual(missing, [], `${label} missing keys`);
    assert.deepEqual(extra, [], `${label} has extra keys`);
    for (const key of baseKeys) {
      assert.equal(typeof data[key], 'string', `${label}:${key} must be a string`);
      assert.ok(data[key].trim().length > 0, `${label}:${key} is empty`);
      assert.deepEqual(placeholders(data[key]), placeholders(reference[key]), `${label}:${key} placeholder mismatch`);
    }
    assert.ok(data._meta && data._meta.code, `${label} missing _meta.code`);
  }
  assert.ok(localeFiles.length >= 4);
});

test('translation lookup, interpolation and language normalization', () => {
  assert.notEqual(t('en', 'buttons.stats'), t('ar', 'buttons.stats'));
  assert.match(t('en', 'buttons.stats'), /stats/i);
  assert.match(t('ru', 'buttons.stats'), /статистика/i);
  assert.match(t('zh', 'buttons.stats'), /统计/);
  assert.equal(t('en', 'common.job_line', { jobId: 42 }), 'Request #42');
  assert.equal(t('ru', 'common.job_line', { jobId: 42 }), 'Запрос #42');
  assert.equal(t('zh', 'common.job_line', { jobId: 42 }), '请求 #42');
  // Unknown language falls back to the default (English).
  assert.equal(t('de', 'buttons.stats'), t('en', 'buttons.stats'));
  // Missing key falls back to English if present there, otherwise returns the key.
  assert.equal(t('en', 'definitely.missing.key'), 'definitely.missing.key');

  assert.equal(normalizeLanguage('en-US'), 'en');
  assert.equal(normalizeLanguage('ru-RU'), 'ru');
  assert.equal(normalizeLanguage('zh-Hans-CN'), 'zh');
  assert.equal(normalizeLanguage('ar'), 'ar');
  assert.equal(normalizeLanguage('de'), null);
  assert.equal(normalizeLanguage(''), null);
  assert.equal(detectLanguageFromTelegram('zh-hans'), 'zh');
  assert.equal(detectLanguageFromTelegram('fr'), null);

  const langs = availableLanguages();
  assert.deepEqual(langs.map((l) => l.code).slice(0, 4), ['en', 'ar', 'ru', 'zh']);
  assert.ok(getMessages('en')['buttons.stats']);
  reloadLocales();
  assert.ok(languageCodes().includes('en'));
});

test('new users get auto-detected language; explicit choice is preserved', () => {
  const db = openDatabase(':memory:');
  const tz = 'Asia/Riyadh';
  const now = Date.now();
  const base = { id: 900, username: 'polyglot', first_name: 'P' };

  const ru = upsertUser(db, { ...base, id: 901, language_code: 'ru-RU' }, tz, now, { defaultLanguage: 'ar', autoDetect: true });
  assert.equal(ru.language, 'ru');
  assert.equal(getUserLanguage(db, 901, new Settings(db)), 'ru');

  const zh = upsertUser(db, { ...base, id: 902, language_code: 'zh-hans' }, tz, now, { defaultLanguage: 'ar', autoDetect: true });
  assert.equal(zh.language, 'zh');

  // Unsupported Telegram language -> default language.
  const fallback = upsertUser(db, { ...base, id: 903, language_code: 'de' }, tz, now, { defaultLanguage: 'en', autoDetect: true });
  assert.equal(fallback.language, 'en');

  // Auto-detect disabled -> always default language.
  const noDetect = upsertUser(db, { ...base, id: 904, language_code: 'ru' }, tz, now, { defaultLanguage: 'ar', autoDetect: false });
  assert.equal(noDetect.language, 'ar');

  // Existing user's chosen language is never overwritten by later upserts.
  setUserLanguage(db, 901, 'en');
  const updated = upsertUser(db, { ...base, id: 901, language_code: 'ru-RU', username: 'newname' }, tz, now + 1000, { defaultLanguage: 'ar', autoDetect: true });
  assert.equal(updated.language, 'en');
  assert.equal(updated.username, 'newname');

  const settings = new Settings(db);
  assert.equal(settings.get('defaultLanguage'), 'en');
  const anon = resolveUserLanguage({ language: null }, settings);
  assert.equal(anon, 'en');
  settings.set('defaultLanguage', 'ru');
  assert.equal(getUserLanguage(db, 9999, settings), 'ru');

  // Language column migration v2 + media cache metadata v3 + pending probe columns v4 exist.
  assert.equal(db.get('PRAGMA user_version').user_version, 4);
  assert.equal(getUser(db, 902).language, 'zh');
});

test('catalogs are emoji-free, use the single /start menu and have no internal help notes', () => {
  const emoji = /[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D]/u;
  for (const file of localeFiles) {
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    for (const [key, value] of Object.entries(data)) {
      if (key === '_meta') continue;
      assert.equal(emoji.test(value), false, `${path.basename(file)}:${key} still contains an emoji`);
    }
    for (const removed of ['commands.help', 'buttons.help', 'start.platforms1', 'start.platforms2', 'start.join_hint', 'help.title', 'help.quota_free']) {
      assert.equal(removed in data, false, `${path.basename(file)} should not contain ${removed}`);
    }
    for (const key of ['start.welcome', 'start.intro', 'start.platforms', 'start.step1', 'start.step2', 'start.step3', 'start.required_title', 'start.required_body', 'start.required_footer', 'buttons.check_sub', 'buttons.stats', 'buttons.language']) {
      assert.ok(data[key], `${path.basename(file)} missing ${key}`);
    }
    for (const [key, value] of Object.entries(data)) {
      if (key.startsWith('start.')) assert.equal(/(GrabNest|MediaGrab)/i.test(value), false, `${path.basename(file)}:${key} should not mention the bot name`);
    }
    // The consumer-facing start copy must not expose internal cookie/admin details.
    const startTextAll = Object.entries(data)
      .filter(([k]) => k.startsWith('start.'))
      .map(([, v]) => v)
      .join('\n');
    assert.equal(/كوكيز|cookie/i.test(startTextAll), false, `${path.basename(file)} start text leaks cookie/admin internals`);
  }
});

test('localized settings, errors and texts work per language', () => {
  const db = openDatabase(':memory:');
  const settings = new Settings(db);
  assert.equal(settings.set('defaultLanguage', 'en').ok, true);
  assert.equal(settings.get('defaultLanguage'), 'en');
  assert.equal(settings.set('defaultLanguage', 'xx').ok, false);
  assert.equal(SETTING_SCHEMA.defaultLanguage.values.includes('zh'), true);
  assert.match(describeSettingValue('maintenanceMode', true), /Enabled/i);
  assert.match(describeSettingValue('maintenanceMode', true, 'ar'), /مفعّل/);
  assert.match(describeSettingValue('maintenanceMode', true, 'en'), /Enabled/i);
  assert.match(describeSettingValue('maintenanceMode', false, 'ru'), /Отключено/i);
  assert.match(describeSettingValue('maxVideoHeight', 720, 'zh'), /720p/);
  assert.equal(parseSettingValue('freeDailyQuota', '-5', 'en').ok, false);
  assert.match(parseSettingValue('freeDailyQuota', '-5', 'en').error, /between 0 and 2000/);
  assert.match(parseSettingValue('freeDailyQuota', '-5', 'ar').error, /بين 0 و 2000/);
  assert.equal(parseSettingValue('maintenanceMode', 'вкл').value, true);

  assert.match(userMessageFor('NO_MEDIA', 'en'), /No downloadable/i);
  assert.match(userMessageFor('NO_MEDIA', 'ru'), /не найдено/i);
  assert.match(userMessageFor('NO_MEDIA', 'zh'), /未找到/);
  assert.equal(userMessageFor('SOME_UNKNOWN_CODE', 'en'), userMessageFor('INTERNAL', 'en'));
  for (const code of Object.keys(ERROR_DEFS)) {
    for (const lang of ['ar', 'en', 'ru', 'zh']) {
      assert.ok(userMessageFor(code, lang).length > 0, `${code}/${lang}`);
    }
  }

  const quota = { used: 1, limit: 5, remaining: 4, subscribed: false, membership: { ok: true, missing: [], chats: [] }, settings: { freeDailyQuota: 5, subscribedDailyQuota: 50 } };
  assert.match(texts.startText('en', { firstName: 'Ali', quota, cacheTtlHours: 24 }), /Welcome, Ali/);
  assert.match(texts.startText('ru', { firstName: 'Ali', quota, cacheTtlHours: 24 }), /Здравствуйте, Ali/);
  assert.match(texts.startText('zh', { firstName: 'Ali', quota, cacheTtlHours: 24 }), /你好，Ali/);
  assert.equal(/cookie|admin|queue/i.test(texts.startText('en', { firstName: 'Ali', quota, cacheTtlHours: 24 })), false);

  const startWithChannels = texts.startText('en', {
    firstName: '<Ali>',
    quota,
    requiredChats: [{ chat_id: 1, title: '<Channel>', invite_link: 'https://t.me/x' }],
    cacheTtlHours: 12,
  });
  assert.ok(startWithChannels.includes('&lt;Ali&gt;'));
  assert.ok(startWithChannels.includes('&lt;Channel&gt;'));
  assert.ok(startWithChannels.includes('Higher quota'));
  assert.ok(startWithChannels.includes('50 links per day'));
  assert.ok(startWithChannels.includes('I have subscribed'));
  assert.equal(texts.startText('en', { firstName: 'Ali', quota: { ...quota, subscribed: true }, requiredChats: [{ chat_id: 1, title: 'Chan' }], cacheTtlHours: 12 }).includes('refresh your quota'), false);
  assert.equal(typeof texts.helpText, 'undefined');

  const botStats = { users: 1200, requests: 5400, downloads: 4300, items: 9100, videos: 2500, photos: 6000, audios: 600, bytes: 104857600 };
  const startStatsEn = texts.startText('en', { firstName: 'Ali', quota, cacheTtlHours: 24, botStats });
  assert.match(startStatsEn, /Bot statistics/);
  assert.match(startStatsEn, /Users: <b>1,200<\/b>/);
  assert.match(startStatsEn, /Links requested: <b>5,400<\/b>/);
  assert.match(startStatsEn, /Successful downloads: <b>4,300<\/b>/);
  assert.match(startStatsEn, /Files downloaded: <b>9,100<\/b>/);
  assert.match(startStatsEn, /Videos: <b>2,500<\/b> • Photos: <b>6,000<\/b> • Audio: <b>600<\/b>/);
  assert.match(startStatsEn, /Total size: <b>100\.0 MB<\/b>/);
  assert.equal(/[\p{Extended_Pictographic}]/u.test(startStatsEn), false);
  const startStatsAr = texts.startText('ar', { firstName: 'Ali', quota, cacheTtlHours: 24, botStats });
  assert.match(startStatsAr, /إحصائيات البوت/);
  assert.match(startStatsAr, /المستخدمون: <b>1,200<\/b>/);
  assert.match(startStatsAr, /الملفات المحمّلة: <b>9,100<\/b>/);
  assert.equal(texts.startText('en', { firstName: 'Ali', quota, cacheTtlHours: 24 }).includes('Bot statistics'), false);

  const settingsAll = settings.all();
  assert.match(texts.adminHomeText('en', { queueCounts: { queued: 1, processing: 2, waiting: 3, done: 0, failed: 0 }, memory: { rss: 10, heapUsed: 5 }, uptimeSeconds: 65, settings: settingsAll, cacheStats: { count: 2, bytes: 100 } }), /Admin panel/);
  assert.match(texts.adminSettingsText('zh', { settings: settingsAll, page: 0, pageSize: 8 }), /机器人设置/);

  const menuEn = JSON.stringify(kb.mainMenuKeyboard('en', { isAdmin: false }));
  assert.match(menuEn, /My stats/);
  assert.match(menuEn, /Language/);
  assert.equal(/help/i.test(menuEn), false);
  assert.equal(/[\p{Extended_Pictographic}]/u.test(menuEn), false);
  const menuWithChannels = kb.mainMenuKeyboard('en', {
    isAdmin: true,
    requiredChats: [{ chat_id: -1001, title: 'MediaGrab News', invite_link: 'https://t.me/mediagrab_news' }],
  });
  const menuJson = JSON.stringify(menuWithChannels);
  assert.ok(menuJson.includes('https://t.me/mediagrab_news'));
  assert.ok(menuJson.includes('subchk'));
  assert.ok(menuJson.includes('I have subscribed'));
  assert.ok(menuJson.includes('ad:home'));
  const menuNoChannels = JSON.stringify(kb.mainMenuKeyboard('en', { isAdmin: false }));
  assert.equal(menuNoChannels.includes('subchk'), false);

  const langKb = JSON.stringify(kb.languageKeyboard('ar'));
  assert.ok(langKb.includes('lang:en'));
  assert.ok(langKb.includes('English'));
  assert.ok(langKb.includes('Русский'));
  assert.ok(langKb.includes('简体中文'));
  assert.equal(/[\p{Extended_Pictographic}]/u.test(langKb), false);

  const captionEn = buildCaption({ lang: 'en', platform: 'youtube', meta: {}, items: [{}, {}], totalBytes: 2048, mode: 'video' });
  assert.match(captionEn, /YouTube — Downloaded/);
  assert.match(captionEn, /2 file/);
  assert.equal(/[\p{Extended_Pictographic}]/u.test(captionEn), false);
  const captionRu = buildCaption({ lang: 'ru', platform: 'tiktok', meta: {}, items: [{}], totalBytes: 10, mode: 'audio' });
  assert.match(captionRu, /Аудиофайл/);
  const captionZh = buildCaption({ lang: 'zh', platform: 'instagram', meta: { title: '标题', uploader: '作者' }, items: [{}], totalBytes: 10, mode: 'video' });
  assert.match(captionZh, /标题/);
  assert.match(captionZh, /作者/);
});
