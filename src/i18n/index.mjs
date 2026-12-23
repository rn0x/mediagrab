import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const LOCALES_DIR = path.resolve(__dirname, '..', '..', 'locales');
const FALLBACK_LANG = 'en';

const locales = new Map();

function readLocales() {
  locales.clear();
  let files = [];
  try {
    files = fs.readdirSync(LOCALES_DIR).filter((f) => f.toLowerCase().endsWith('.json'));
  } catch (err) {
    console.warn(`[i18n] Could not read locales dir ${LOCALES_DIR}: ${err.message}`);
    return;
  }
  for (const file of files) {
    try {
      const data = JSON.parse(fs.readFileSync(path.join(LOCALES_DIR, file), 'utf8'));
      const metaIn = data._meta && typeof data._meta === 'object' ? data._meta : {};
      const code = String(metaIn.code || path.basename(file, '.json')).toLowerCase();
      const messages = {};
      for (const [key, value] of Object.entries(data)) {
        if (key === '_meta') continue;
        if (typeof value === 'string') messages[key] = value;
      }
      locales.set(code, {
        meta: {
          code,
          name: String(metaIn.name || code),
          nativeName: String(metaIn.nativeName || metaIn.name || code),
          flag: String(metaIn.flag || ''),
          rtl: Boolean(metaIn.rtl),
          order: Number(metaIn.order) || 999,
        },
        messages,
      });
    } catch (err) {
      console.warn(`[i18n] Failed to load locale ${file}: ${err.message}`);
    }
  }
}

readLocales();

export function reloadLocales() {
  readLocales();
}

export function defaultLanguage() {
  if (locales.has(FALLBACK_LANG)) return FALLBACK_LANG;
  const first = availableLanguages()[0];
  return first ? first.code : 'en';
}

export function availableLanguages() {
  return [...locales.values()]
    .map((entry) => entry.meta)
    .sort((a, b) => a.order - b.order || a.code.localeCompare(b.code));
}

export function languageCodes() {
  return availableLanguages().map((meta) => meta.code);
}

export function getLanguageMeta(code) {
  const normalized = normalizeLanguage(code);
  return normalized ? locales.get(normalized).meta : null;
}

/** Maps 'en-US', 'zh-hans', 'ru' etc. to a supported locale code, or null. */
export function normalizeLanguage(code) {
  const raw = String(code || '').trim().toLowerCase();
  if (!raw) return null;
  if (locales.has(raw)) return raw;
  const base = raw.split(/[-_]/)[0];
  if (locales.has(base)) return base;
  // Chinese variants
  if (base === 'zh' && locales.has('zh')) return 'zh';
  return null;
}

export function isSupportedLanguage(code) {
  return normalizeLanguage(code) !== null;
}

export function detectLanguageFromTelegram(languageCode) {
  return normalizeLanguage(languageCode);
}

export function getMessages(lang) {
  const normalized = normalizeLanguage(lang) || defaultLanguage();
  return locales.get(normalized)?.messages || {};
}

/**
 * Translate a flattened key ("buttons.stats") with {placeholder} interpolation.
 * Falls back to English (or the first available locale) when a key/language is missing.
 */
export function t(lang, key, vars = {}) {
  const normalized = normalizeLanguage(lang);
  const fallback = locales.has(FALLBACK_LANG) ? FALLBACK_LANG : defaultLanguage();
  let template =
    (normalized && locales.get(normalized)?.messages[key]) ??
    locales.get(fallback)?.messages[key];

  if (template === undefined) return String(key);
  if (vars && typeof vars === 'object') {
    template = template.replace(/\{(\w+)\}/g, (match, name) => {
      const value = vars[name];
      return value === undefined || value === null ? '' : String(value);
    });
  }
  return template;
}

export function hasKey(lang, key) {
  const normalized = normalizeLanguage(lang);
  return Boolean(normalized && Object.prototype.hasOwnProperty.call(locales.get(normalized)?.messages || {}, key));
}

export function baseLocaleKeys() {
  const fallback = locales.has(FALLBACK_LANG) ? FALLBACK_LANG : defaultLanguage();
  return Object.keys(locales.get(fallback)?.messages || {});
}
