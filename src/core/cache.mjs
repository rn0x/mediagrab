import path from 'node:path';
import { removeDir, dirSize, ensureDir } from '../util/fs.mjs';

/**
 * Media cache: Telegram file_id metadata + local files kept for cacheTtlHours.
 * Rows are keyed by sha256(platform|canonicalUrl|mode|outputProfile).
 */
export class MediaCache {
  constructor({ db, filesDir, logger }) {
    this.db = db;
    this.filesDir = filesDir;
    this.logger = logger;
  }

  dirForKey(cacheKey) {
    return path.join(this.filesDir, cacheKey);
  }

  get(cacheKey, now = Date.now()) {
    const row = this.db.get('SELECT * FROM media_cache WHERE cache_key = ?', cacheKey);
    if (!row || row.expires_at <= now) return null;
    let items = [];
    try {
      items = JSON.parse(row.items_json);
    } catch {
      return null;
    }
    if (!Array.isArray(items) || items.length === 0) return null;
    return { ...row, items };
  }

  getAny(cacheKey) {
    const row = this.db.get('SELECT * FROM media_cache WHERE cache_key = ?', cacheKey);
    if (!row) return null;
    try {
      return { ...row, items: JSON.parse(row.items_json) };
    } catch {
      return null;
    }
  }

  /** Latest fresh cache entry that contains downloadable video files for this URL (used to extract audio locally). */
  findVideoEntry(platform, normalizedUrl, now = Date.now()) {
    const row = this.db.get(
      `SELECT * FROM media_cache
       WHERE platform = ? AND normalized_url = ? AND mode = 'video' AND has_video = 1 AND expires_at > ?
       ORDER BY created_at DESC LIMIT 1`,
      platform,
      normalizedUrl,
      now,
    );
    if (!row) return null;
    try {
      return { ...row, items: JSON.parse(row.items_json) };
    } catch {
      return null;
    }
  }

  save({
    cacheKey,
    url,
    normalizedUrl,
    platform,
    mode,
    mediaType,
    items,
    caption,
    description = null,
    metaJson = null,
    hasVideo,
    hasAudio,
    counts,
    totalBytes,
    ttlHours,
    now = Date.now(),
  }) {
    const expiresAt = now + Math.max(1, Number(ttlHours) || 24) * 3600_000;
    this.db.run(
      `INSERT INTO media_cache
         (cache_key, url, normalized_url, platform, mode, media_type, items_json, caption, description, meta_json, item_count,
          total_bytes, videos_count, photos_count, audios_count, has_video, has_audio, created_at, expires_at, hits, last_hit_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
       ON CONFLICT(cache_key) DO UPDATE SET
         url = excluded.url, normalized_url = excluded.normalized_url, platform = excluded.platform, mode = excluded.mode,
         media_type = excluded.media_type, items_json = excluded.items_json, caption = excluded.caption,
         description = excluded.description, meta_json = excluded.meta_json,
         item_count = excluded.item_count, total_bytes = excluded.total_bytes, videos_count = excluded.videos_count,
         photos_count = excluded.photos_count, audios_count = excluded.audios_count, has_video = excluded.has_video,
         has_audio = excluded.has_audio, created_at = excluded.created_at, expires_at = excluded.expires_at,
         hits = 0, last_hit_at = NULL`,
      cacheKey,
      url,
      normalizedUrl,
      platform,
      mode,
      mediaType || null,
      JSON.stringify(items),
      caption || null,
      description || null,
      metaJson || null,
      items.length,
      totalBytes || 0,
      counts?.videos || 0,
      counts?.photos || 0,
      counts?.audios || 0,
      hasVideo ? 1 : 0,
      hasAudio ? 1 : 0,
      now,
      expiresAt,
    );
    return expiresAt;
  }

  touch(cacheKey, now = Date.now()) {
    this.db.run('UPDATE media_cache SET hits = hits + 1, last_hit_at = ? WHERE cache_key = ?', now, cacheKey);
  }

  /** Removes the cache row immediately (used when file_ids are rejected). */
  invalidate(cacheKey) {
    this.db.run('DELETE FROM media_cache WHERE cache_key = ?', cacheKey);
  }

  async removeEntry(cacheKey) {
    this.db.run('DELETE FROM media_cache WHERE cache_key = ?', cacheKey);
    await removeDir(this.dirForKey(cacheKey)).catch(() => {});
  }

  async cleanup(now = Date.now()) {
    const expired = this.db.all('SELECT cache_key FROM media_cache WHERE expires_at <= ?', now);
    for (const row of expired) {
      this.db.run('DELETE FROM media_cache WHERE cache_key = ?', row.cache_key);
      await removeDir(this.dirForKey(row.cache_key)).catch((err) => {
        this.logger?.warn('cache dir cleanup failed', { key: row.cache_key, error: err.message });
      });
    }
    return expired.length;
  }

  async clearAll() {
    const rows = this.db.all('SELECT cache_key FROM media_cache');
    this.db.run('DELETE FROM media_cache');
    await ensureDir(this.filesDir);
    const { readdir } = await import('node:fs/promises');
    let entries = [];
    try {
      entries = await readdir(this.filesDir, { withFileTypes: true });
    } catch {
      entries = [];
    }
    for (const entry of entries) {
      await removeDir(path.join(this.filesDir, entry.name)).catch(() => {});
    }
    return rows.length;
  }

  async stats() {
    const row = this.db.get('SELECT COUNT(*) AS count, COALESCE(SUM(total_bytes), 0) AS bytes, COALESCE(SUM(hits), 0) AS hits FROM media_cache');
    const diskBytes = await dirSize(this.filesDir);
    return { count: row?.count || 0, bytes: row?.bytes || 0, hits: row?.hits || 0, diskBytes };
  }
}
