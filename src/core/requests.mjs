import { randomId } from '../util/time.mjs';

export function createPendingRequest(
  db,
  {
    userId,
    chatId,
    url,
    normalizedUrl,
    platform,
    mediaKind = null,
    hasAudio = null,
    itemCount = 0,
    ttlMs = 10 * 60_000,
  },
  now = Date.now(),
) {
  const id = randomId(6);
  db.run(
    `INSERT INTO pending_requests
       (id, user_id, chat_id, url, normalized_url, platform, media_kind, has_audio, item_count, created_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    id,
    userId,
    chatId,
    url,
    normalizedUrl,
    platform,
    mediaKind || null,
    hasAudio === true ? 1 : hasAudio === false ? 0 : null,
    Number.isFinite(Number(itemCount)) ? Math.max(0, Number(itemCount)) : 0,
    now,
    now + ttlMs,
  );
  return id;
}

export function getPendingRequest(db, id) {
  return db.get('SELECT * FROM pending_requests WHERE id = ?', id) || null;
}

/** Whether a pending request's probed media supports the requested mode. */
export function requestSupportsMode(req, mode) {
  if (!req) return false;
  if (mode === 'audio') return req.has_audio !== 0;
  if (mode === 'video') return req.media_kind !== 'audio';
  return false;
}

export function cleanupPendingRequests(db, now = Date.now()) {
  db.run('DELETE FROM pending_requests WHERE expires_at < ? OR (used_at IS NOT NULL AND used_at < ?)', now, now - 3600_000);
}
