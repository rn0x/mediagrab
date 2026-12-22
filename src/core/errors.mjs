/**
 * Central error model + output classification for yt-dlp / gallery-dl / ffmpeg failures.
 * Every failure gets a stable code, a type (user | system) and a retryable flag.
 */

export const ERROR_DEFS = {
  UNSUPPORTED_URL: { type: 'user', retryable: false, message: 'هذا الرابط غير مدعوم حالياً. تأكد من الرابط أو جرّب منصة أخرى.' },
  NO_MEDIA: { type: 'user', retryable: false, message: 'لم يتم العثور على صور أو فيديو قابل للتحميل في هذا الرابط.' },
  NO_AUDIO: { type: 'user', retryable: false, message: 'لا يوجد صوت في هذا المحتوى (يبدو أنه صور فقط).' },
  LOGIN_REQUIRED: { type: 'user', retryable: false, message: 'المحتوى يحتاج تسجيل دخول/كوكيز. أبلغ المدير لإضافة كوكيز هذه المنصة.' },
  PRIVATE_CONTENT: { type: 'user', retryable: false, message: 'هذا المحتوى خاص أو غير متاح للعامة.' },
  NOT_FOUND: { type: 'user', retryable: false, message: 'المحتوى غير موجود أو تم حذفه.' },
  GEO_BLOCKED: { type: 'user', retryable: false, message: 'المحتوى محجوب جغرافياً من سيرفر البوت.' },
  RATE_LIMITED: { type: 'system', retryable: true, message: 'المنصة رفضت الطلب مؤقتاً (Rate limit). أعد المحاولة بعد قليل.' },
  FORBIDDEN: { type: 'user', retryable: false, message: 'المنصة رفضت الطلب (403). قد تحتاج المنصة كوكيز صالحة أو IP نظيف.' },
  FORMAT_UNAVAILABLE: { type: 'user', retryable: false, message: 'الجودة أو الصيغة المطلوبة غير متاحة لهذا المحتوى.' },
  FILE_TOO_LARGE: { type: 'user', retryable: false, message: 'حجم الملف أكبر من الحد المسموح للإرسال في تلغرام.' },
  NO_FILES: { type: 'user', retryable: false, message: 'انتهى التحميل بدون إنتاج ملفات.' },
  TIMEOUT: { type: 'system', retryable: true, message: 'انتهت مهلة التحميل. حاول مرة أخرى.' },
  DISK_FULL: { type: 'system', retryable: true, message: 'مساحة التخزين في السيرفر ممتلئة.' },
  TOOL_MISSING: { type: 'system', retryable: false, message: 'أداة التحميل غير متوفرة على السيرفر.' },
  NETWORK: { type: 'system', retryable: true, message: 'مشكلة اتصال بالسيرفر أثناء التحميل.' },
  EXTRACTOR_ERROR: { type: 'system', retryable: true, message: 'المنصة غيّرت شيئاً في صفحتها أو الاستخراج فشل. تم إبلاغ المدير.' },
  MAINTENANCE: { type: 'system', retryable: false, message: 'البوت في وضع الصيانة حالياً.' },
  USER_BLOCKED: { type: 'user', retryable: false, message: 'قام المستخدم بحظر البوت.' },
  MAX_ATTEMPTS: { type: 'system', retryable: false, message: 'فشل الطلب بعد عدة محاولات. تم إبلاغ المدير.' },
  INTERNAL: { type: 'system', retryable: true, message: 'حدث خطأ غير متوقع. تم إبلاغ المدير.' },
};

import { t, normalizeLanguage, defaultLanguage } from '../i18n/index.mjs';

export function userMessageFor(code, lang = 'ar') {
  const safeCode = code in ERROR_DEFS ? code : 'INTERNAL';
  const key = `errors.${safeCode}`;
  const normalized = normalizeLanguage(lang) || defaultLanguage();
  const message = t(normalized, key);
  if (message === key) return ERROR_DEFS[safeCode].message || safeCode;
  return message;
}

export function errorDef(code) {
  return ERROR_DEFS[code] || ERROR_DEFS.INTERNAL;
}

export class AppError extends Error {
  constructor(code, { raw = '', engine = null, retryable = undefined, type = undefined, cause = undefined, meta = undefined } = {}) {
    const def = errorDef(code);
    super(def.message);
    this.name = 'AppError';
    this.code = def === ERROR_DEFS.INTERNAL && code !== 'INTERNAL' ? code : code;
    this.type = type || def.type;
    this.retryable = retryable ?? def.retryable;
    this.userMessage = userMessageFor(code);
    this.raw = String(raw || '').slice(0, 2000);
    this.engine = engine;
    this.cause = cause;
    this.meta = meta;
  }
}

const PATTERNS = [
  { code: 'RATE_LIMITED', re: /HTTP Error 429|429 Too Many|Too Many Requests|exceeded the rate-limit|rate.?limit for accessing posts|rateLimit|slow down/i },
  { code: 'LOGIN_REQUIRED', re: /Sign in to confirm|confirm you.{0,4}re not a bot|captcha challenge|login required|login_required|Please log in|You need to log in|not logged in|Use --cookies|use cookies|cookies are required|empty media response|login page|authentication required|authorization required/i },
  { code: 'PRIVATE_CONTENT', re: /Private video|This video is private|private account|is private|content isn.{0,3}t available to everyone|not available to everyone|subscriber-only|followers-only|followers only/i },
  { code: 'GEO_BLOCKED', re: /not available in your country|not available from your location|geo.?restrict|blocked it in your country|in your country/i },
  { code: 'UNSUPPORTED_URL', re: /Unsupported URL|is not a valid URL|No suitable extractor|Unsupported site|no extractor/i },
  { code: 'NOT_FOUND', re: /HTTP Error 404|404: Not Found|not found|does not exist|has been removed|no longer available|video unavailable|This video is unavailable|content is no longer available|User not found|Post not found|TikTok video .* not found/i },
  { code: 'FORBIDDEN', re: /HTTP Error 403|403: Forbidden|Forbidden/i },
  { code: 'FORMAT_UNAVAILABLE', re: /Requested format is not available|format is not available/i },
  { code: 'NO_MEDIA', re: /No video formats found|There is no video in this post|No media found|no downloadable|Nothing to download|No results|no files? found|No images|No videos/i },
  { code: 'DISK_FULL', re: /ENOSPC|no space left on device/i },
  { code: 'TOOL_MISSING', re: /ENOENT|not recognized as an internal or external command|command not found|No such file or directory.*(yt-dlp|gallery-dl|ffmpeg|deno)/i },
  { code: 'TIMEOUT', re: /timed out|timeout|ETIMEDOUT|ESOCKETTIMEDOUT|ReadTimeout|ConnectTimeout/i },
  { code: 'NETWORK', re: /ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|Temporary failure in name resolution|getaddrinfo|socket hang up|Remote end closed connection|Connection Reset|Network is unreachable|Unable to connect|proxy/i },
  { code: 'EXTRACTOR_ERROR', re: /Unable to extract|Failed to parse|KeyError|TypeError|AttributeError|IndexError|ValueError|JSONDecodeError|Unexpected response|Failed to decrypt|nsig extraction failed|Some formats may be missing/i },
];

/**
 * Convert raw stderr/exit info into an AppError.
 */
export function classifyFailure({ engine = null, stderr = '', stdout = '', exitCode = null, timedOut = false, spawnError = null } = {}) {
  const text = `${spawnError ? `${spawnError.code || ''} ${spawnError.message || ''}\n` : ''}${stderr || ''}\n${stdout || ''}`.trim();
  const raw = text.slice(-2000);

  if (timedOut) return new AppError('TIMEOUT', { raw, engine });
  if (spawnError) {
    if (spawnError.code === 'ENOENT') return new AppError('TOOL_MISSING', { raw, engine, cause: spawnError });
    if (spawnError.code === 'ENOSPC') return new AppError('DISK_FULL', { raw, engine, cause: spawnError });
    return new AppError('NETWORK', { raw, engine, cause: spawnError });
  }

  for (const { code, re } of PATTERNS) {
    if (re.test(text)) return new AppError(code, { raw, engine });
  }

  if (exitCode === 0) {
    return new AppError('NO_FILES', { raw, engine, type: 'user', retryable: false });
  }
  return new AppError('EXTRACTOR_ERROR', { raw, engine });
}

export function appErrorFrom(err, fallbackCode = 'INTERNAL') {
  if (err instanceof AppError) return err;
  const code = err?.code && ERROR_DEFS[err.code] ? err.code : fallbackCode;
  const wrapped = new AppError(code, { raw: err?.stack || err?.message || String(err), cause: err });
  return wrapped;
}
