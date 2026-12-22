import { dayKey } from '../util/time.mjs';

export function getUsed(db, userId, day) {
  const row = db.get('SELECT used FROM quota_usage WHERE user_id = ? AND day = ?', userId, day);
  return row?.used || 0;
}

/** Must be called inside a DB transaction when used for reservation. */
export function incrementUsage(db, userId, day) {
  db.run(
    `INSERT INTO quota_usage (user_id, day, used) VALUES (?, ?, 1)
     ON CONFLICT(user_id, day) DO UPDATE SET used = used + 1`,
    userId,
    day,
  );
}

export function decrementUsage(db, userId, day) {
  db.run(
    `UPDATE quota_usage SET used = CASE WHEN used > 0 THEN used - 1 ELSE 0 END
     WHERE user_id = ? AND day = ?`,
    userId,
    day,
  );
}

export function getDailyLimit(settings, isSubscribed) {
  const free = Number(settings.freeDailyQuota) || 0;
  const subscribed = Number(settings.subscribedDailyQuota) || 0;
  return isSubscribed ? subscribed : free;
}

export function getQuotaInfo({ db, settings, userId, isSubscribed, timezone, now = Date.now() }) {
  const day = dayKey(now, timezone || settings.timezone);
  const used = getUsed(db, userId, day);
  const limit = getDailyLimit(settings, isSubscribed);
  return { day, used, limit, remaining: Math.max(0, limit - used) };
}
