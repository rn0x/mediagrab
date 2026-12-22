import { randomId } from '../util/time.mjs';

export function createPendingRequest(
  db,
  { userId, chatId, url, normalizedUrl, platform, ttlMs = 10 * 60_000 },
  now = Date.now(),
) {
  const id = randomId(6);
  db.run(
    `INSERT INTO pending_requests (id, user_id, chat_id, url, normalized_url, platform, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    userId,
    chatId,
    url,
    normalizedUrl,
    platform,
    now,
    now + ttlMs,
  );
  return id;
}

export function getPendingRequest(db, id) {
  return db.get('SELECT * FROM pending_requests WHERE id = ?', id) || null;
}

export function cleanupPendingRequests(db, now = Date.now()) {
  db.run('DELETE FROM pending_requests WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)', now, now - 3600_000);
}
