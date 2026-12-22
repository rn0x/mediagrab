import { dayKey } from '../util/time.mjs';
import { normalizeLanguage, defaultLanguage, getLanguageMeta } from '../i18n/index.mjs';

/** Detects a language for a brand-new user from Telegram's language_code, falling back to options.defaultLanguage. */
export function detectUserLanguage(from, options = {}) {
  const fallback = normalizeLanguage(options.defaultLanguage) || defaultLanguage();
  if (options.autoDetect !== false) {
    const detected = normalizeLanguage(from?.language_code);
    if (detected) return detected;
  }
  return fallback;
}

/**
 * Upsert Telegram user profile. New users increment daily_stats.new_users.
 * options: { defaultLanguage, autoDetect } control the initial UI language.
 */
export function upsertUser(db, from, timezone = 'Asia/Riyadh', now = Date.now(), options = {}) {
  const existing = db.get('SELECT id, last_seen_at, is_blocked FROM users WHERE id = ?', from.id);
  if (!existing) {
    const language = detectUserLanguage(from, options);
    db.tx(() => {
      db.run(
        `INSERT INTO users (id, username, first_name, last_name, language_code, language, created_at, updated_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        from.id,
        from.username || null,
        from.first_name || null,
        from.last_name || null,
        from.language_code || null,
        language,
        now,
        now,
        now,
      );
      const day = dayKey(now, timezone);
      db.run(
        `INSERT INTO daily_stats (day, new_users) VALUES (?, 1)
         ON CONFLICT(day) DO UPDATE SET new_users = new_users + 1`,
        day,
      );
    });
  } else {
    db.run(
      `UPDATE users SET username = ?, first_name = ?, last_name = ?, language_code = ?, updated_at = ?, last_seen_at = ?
       WHERE id = ?`,
      from.username || null,
      from.first_name || null,
      from.last_name || null,
      from.language_code || null,
      now,
      now,
      from.id,
    );
  }
  return db.get('SELECT * FROM users WHERE id = ?', from.id);
}

export function getUser(db, userId) {
  return db.get('SELECT * FROM users WHERE id = ?', userId) || null;
}

export function resolveUserLanguage(userRow, settings) {
  const fallback = normalizeLanguage(settings?.get?.('defaultLanguage')) || defaultLanguage();
  return normalizeLanguage(userRow?.language) || fallback;
}

export function getUserLanguage(db, userId, settings) {
  const row = db.get('SELECT language FROM users WHERE id = ?', userId);
  return resolveUserLanguage(row, settings) || defaultLanguage();
}

export function setUserLanguage(db, userId, language, now = Date.now()) {
  const normalized = normalizeLanguage(language);
  if (!normalized) return null;
  db.run('UPDATE users SET language = ?, updated_at = ? WHERE id = ?', normalized, now, userId);
  return normalized;
}

export function setUserBlocked(db, userId, blocked, reason = null, now = Date.now()) {
  db.run('UPDATE users SET is_blocked = ?, block_reason = ?, updated_at = ? WHERE id = ?', blocked ? 1 : 0, blocked ? reason : null, now, userId);
}

export function incrementUserRequests(db, userId) {
  db.run('UPDATE users SET requests_count = requests_count + 1 WHERE id = ?', userId);
}

export function listBroadcastRecipients(db) {
  return db.all('SELECT id FROM users WHERE is_blocked = 0 ORDER BY id').map((r) => r.id);
}

export function countBroadcastRecipients(db) {
  return db.get('SELECT COUNT(*) AS c FROM users WHERE is_blocked = 0')?.c || 0;
}

export function languageMetaFor(language) {
  return getLanguageMeta(language);
}
