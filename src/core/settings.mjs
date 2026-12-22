import { isValidTimeZone } from '../util/time.mjs';
import { config } from '../config.mjs';
import { t, availableLanguages, languageCodes, normalizeLanguage, defaultLanguage, getLanguageMeta } from '../i18n/index.mjs';

const BOOL_TRUE = ['1', 'true', 'yes', 'on', 'نعم', 'مفعل', 'مفعّل', 'تشغيل', 'вкл', 'да', '是', '开启', '启用'];
const BOOL_FALSE = ['0', 'false', 'no', 'off', 'لا', 'معطل', 'معطّل', 'ايقاف', 'إيقاف', 'выкл', 'нет', '否', '关闭', '禁用'];

/**
 * Admin-configurable settings with validation + defaults.
 * Order here is the order shown in the admin panel.
 * Labels/hints in SETTING_SCHEMA are Arabic fallbacks; localized versions live in locales/*.json
 * under settings.<key>.label / settings.<key>.hint.
 */
export const SETTING_SCHEMA = {
  freeDailyQuota: { type: 'int', min: 0, max: 2000, default: 5, label: 'الحصة المجانية اليومية', hint: 'عدد الروابط المجانية لكل مستخدم في اليوم' },
  subscribedDailyQuota: { type: 'int', min: 0, max: 10000, default: 50, label: 'حصة المشتركين اليومية', hint: 'عدد الروابط لمن يشترك في كل القنوات الإلزامية' },
  maxActiveJobsPerUser: { type: 'int', min: 1, max: 10, default: 2, label: 'أقصى طلبات نشطة للمستخدم', hint: 'عدد الطلبات التي يمكن أن تكون في الطابور لنفس المستخدم' },
  maxConcurrentJobs: { type: 'int', min: 1, max: 8, default: config.workerConcurrency, label: 'التحميلات المتزامنة', hint: 'عدد التحميلات التي تعمل في نفس الوقت' },
  maxQueueSize: { type: 'int', min: 10, max: 5000, default: 200, label: 'أقصى حجم للطابور', hint: 'إجمالي الطلبات المنتظرة والجارية' },
  rateLimitPerMinute: { type: 'int', min: 1, max: 60, default: 6, label: 'حد الروابط في الدقيقة', hint: 'أقصى عدد روابط يرسلها المستخدم في الدقيقة' },
  cooldownSeconds: { type: 'int', min: 0, max: 300, default: 3, label: 'التبريد بين الروابط (ثانية)', hint: 'أقل فاصل زمني بين رابط وآخر لنفس المستخدم' },
  maxVideoHeight: { type: 'enum', values: [360, 480, 720, 1080, 1440, 2160], default: 1080, label: 'أقصى جودة فيديو', hint: 'الارتفاع الأقصى للفيديو (يقلل الحجم ويزيد السرعة)' },
  audioFormat: { type: 'enum', values: ['mp3', 'm4a', 'opus'], default: 'mp3', label: 'صيغة الصوت', hint: 'صيغة الملف عند اختيار تحميل الصوت فقط' },
  audioBitrate: { type: 'enum', values: ['128K', '192K', '256K', '320K'], default: '192K', label: 'جودة الصوت', hint: 'Bitrate الصوت عند التحويل' },
  maxFileSizeMb: { type: 'int', min: 0, max: 2000, default: 0, label: 'أقصى حجم للملف (MB)', hint: '0 = تلقائي (50MB للـ API السحابي، 2000MB للخادم المحلي)' },
  maxAlbumItems: { type: 'int', min: 1, max: 50, default: 20, label: 'أقصى عدد ملفات للطلب', hint: 'حد أقصى لعناصر الألبوم/المجلد الواحد' },
  cacheTtlHours: { type: 'int', min: 1, max: 168, default: 24, label: 'مدة بقاء الكاش (ساعة)', hint: 'بعدها يُحذف الملف وتُلغى إعادة الإرسال الفوري' },
  concurrentFragments: { type: 'int', min: 1, max: 16, default: 4, label: 'تجزئات التحميل المتوازية', hint: 'قيمة -N في yt-dlp للمقاطع (HLS/DASH)' },
  useAria2: { type: 'bool', default: true, label: 'تسريع aria2c', hint: 'استخدام aria2c للملفات المباشرة إن كان متوفراً' },
  autoUpdateTools: { type: 'bool', default: true, label: 'تحديث الأدوات تلقائياً', hint: 'yt-dlp / gallery-dl / deno / ffmpeg' },
  ytDlpChannel: { type: 'enum', values: ['stable', 'nightly'], default: 'stable', label: 'قناة تحديث yt-dlp', hint: 'stable = إصدارات مستقرة، nightly = إصلاحات أسرع' },
  maintenanceMode: { type: 'bool', default: false, label: 'وضع الصيانة', hint: 'إيقاف استقبال الطلبات من المستخدمين مؤقتاً' },
  maintenanceMessage: { type: 'string', min: 1, max: 500, default: 'البوت قيد الصيانة حالياً، حاول لاحقاً.', label: 'رسالة الصيانة', hint: 'تظهر للمستخدمين أثناء وضع الصيانة' },
  timezone: { type: 'timezone', default: config.defaultTimezone || 'Asia/Riyadh', label: 'المنطقة الزمنية', hint: 'تُستخدم لتحديد يوم تجديد الحصص والإحصائيات' },
  defaultLanguage: { type: 'enum', values: languageCodes(), default: defaultLanguage(), label: 'اللغة الافتراضية', hint: 'لغة البوت للمستخدمين الجدد الذين لا يمكن اكتشاف لغتهم' },
  autoDetectLanguage: { type: 'bool', default: true, label: 'اكتشاف اللغة تلقائياً', hint: 'اختيار لغة تلغرام للمستخدم الجديد إن كانت مدعومة' },
};

export const SETTING_KEYS = Object.keys(SETTING_SCHEMA);

/** Refresh enum values when locale files are reloaded/extended. */
export function refreshSettingSchemaLanguages() {
  const codes = languageCodes();
  if (codes.length > 0) {
    SETTING_SCHEMA.defaultLanguage.values = codes;
    if (!codes.includes(SETTING_SCHEMA.defaultLanguage.default)) SETTING_SCHEMA.defaultLanguage.default = defaultLanguage();
  }
}

export function settingLabel(lang, key) {
  const meta = SETTING_SCHEMA[key];
  const keyPath = `settings.${key}.label`;
  const value = t(lang, keyPath);
  return value === keyPath ? meta?.label || key : value;
}

export function settingHint(lang, key) {
  const meta = SETTING_SCHEMA[key];
  const keyPath = `settings.${key}.hint`;
  const value = t(lang, keyPath);
  return value === keyPath ? meta?.hint || '' : value;
}

export function parseSettingValue(key, input, lang = 'ar') {
  const def = SETTING_SCHEMA[key];
  if (!def) return { ok: false, error: t(lang, 'settings.errors.unknown') };
  let value = input;

  if (def.type === 'int') {
    if (typeof value === 'string') value = value.trim();
    if (value === '' || value === null || value === undefined) return { ok: false, error: t(lang, 'settings.errors.int') };
    const n = Number(value);
    if (!Number.isInteger(n)) return { ok: false, error: t(lang, 'settings.errors.int') };
    if (n < def.min || n > def.max) {
      return { ok: false, error: t(lang, 'settings.errors.int_range', { min: def.min, max: def.max }) };
    }
    return { ok: true, value: n };
  }

  if (def.type === 'bool') {
    if (typeof value === 'boolean') return { ok: true, value };
    const s = String(value).trim().toLowerCase();
    if (BOOL_TRUE.includes(s)) return { ok: true, value: true };
    if (BOOL_FALSE.includes(s)) return { ok: true, value: false };
    return { ok: false, error: t(lang, 'settings.errors.bool') };
  }

  if (def.type === 'enum') {
    if (key === 'defaultLanguage') refreshSettingSchemaLanguages();
    const s = String(value).trim();
    const found = def.values.find((v) => String(v).toLowerCase() === s.toLowerCase());
    if (found === undefined) {
      return { ok: false, error: t(lang, 'settings.errors.enum', { values: def.values.join(' / ') }) };
    }
    return { ok: true, value: found };
  }

  if (def.type === 'timezone') {
    const s = String(value).trim();
    if (!isValidTimeZone(s)) return { ok: false, error: t(lang, 'settings.errors.timezone') };
    return { ok: true, value: s };
  }

  if (def.type === 'string') {
    const s = String(value ?? '').trim();
    if (s.length < def.min || s.length > def.max) {
      return { ok: false, error: t(lang, 'settings.errors.string', { min: def.min, max: def.max }) };
    }
    return { ok: true, value: s };
  }

  return { ok: false, error: t(lang, 'settings.errors.unknown') };
}

export function describeSettingValue(key, value, lang = 'ar') {
  const def = SETTING_SCHEMA[key];
  if (!def) return String(value);
  if (def.type === 'bool') return t(lang, value ? 'settings.vals.enabled' : 'settings.vals.disabled');
  if (key === 'maxVideoHeight') return t(lang, 'settings.vals.height', { value });
  if (key === 'ytDlpChannel') return t(lang, value === 'nightly' ? 'settings.vals.channel_nightly' : 'settings.vals.channel_stable');
  if (key === 'maxFileSizeMb') {
    return Number(value) === 0 ? t(lang, 'settings.vals.auto_size', { mb: config.autoMaxFileSizeMb }) : `${value}MB`;
  }
  if (key === 'cacheTtlHours') return t(lang, 'settings.vals.hours', { value });
  if (key === 'cooldownSeconds') return t(lang, 'settings.vals.seconds', { value });
  if (key === 'defaultLanguage') {
    const meta = getLanguageMeta(value) || getLanguageMeta(normalizeLanguage(value));
    return meta ? `${meta.flag} ${meta.nativeName} (${value})` : String(value);
  }
  return String(value);
}

export class Settings {
  constructor(db) {
    this.db = db;
    this.cache = new Map();
  }

  get(key) {
    if (!SETTING_SCHEMA[key]) throw new Error(`Unknown setting: ${key}`);
    if (this.cache.has(key)) return this.cache.get(key);
    const row = this.db.get('SELECT value FROM settings WHERE key = ?', key);
    if (!row) return SETTING_SCHEMA[key].default;
    try {
      const parsed = JSON.parse(row.value);
      this.cache.set(key, parsed);
      return parsed;
    } catch {
      return SETTING_SCHEMA[key].default;
    }
  }

  all() {
    const out = {};
    for (const key of SETTING_KEYS) out[key] = this.get(key);
    return out;
  }

  set(key, rawValue, lang = 'ar') {
    const parsed = parseSettingValue(key, rawValue, lang);
    if (!parsed.ok) return parsed;
    this.db.run(
      `INSERT INTO settings(key, value, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
      key,
      JSON.stringify(parsed.value),
      Date.now(),
    );
    this.cache.set(key, parsed.value);
    return { ok: true, value: parsed.value };
  }

  invalidate() {
    this.cache.clear();
  }
}

export function supportedLanguageList() {
  return availableLanguages();
}
