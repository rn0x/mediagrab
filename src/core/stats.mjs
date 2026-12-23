import { dayKey } from '../util/time.mjs';

export class Stats {
  constructor({ db, settings, logger }) {
    this.db = db;
    this.settings = settings;
    this.logger = logger;
  }

  today(now = Date.now()) {
    return dayKey(now, this.settings.get('timezone'));
  }

  recordSuccess({ job, counts = {}, itemCount = 0, totalBytes = 0, day, cached = false, now = Date.now() }) {
    const videos = counts.videos || 0;
    const photos = counts.photos || 0;
    const audios = counts.audios || 0;
    const items = itemCount || 0;
    const bytesAdd = cached ? 0 : totalBytes || 0;
    const hitsAdd = cached ? 1 : 0;
    const statsDay = day || this.today(now);
    this.db.tx(() => {
      this.db.run(
        `UPDATE users SET downloads_count = downloads_count + 1, videos_count = videos_count + ?, photos_count = photos_count + ?,
           audios_count = audios_count + ?, items_count = items_count + ?, bytes_total = bytes_total + ?, updated_at = ?
         WHERE id = ?`,
        videos,
        photos,
        audios,
        items,
        bytesAdd,
        now,
        job.user_id,
      );
      this.db.run(
        `INSERT INTO platform_stats (platform, jobs_done, videos, photos, audios, items, bytes)
         VALUES (?, 1, ?, ?, ?, ?, ?)
         ON CONFLICT(platform) DO UPDATE SET
           jobs_done = jobs_done + 1, videos = videos + excluded.videos, photos = photos + excluded.photos,
           audios = audios + excluded.audios, items = items + excluded.items, bytes = bytes + excluded.bytes`,
        job.platform,
        videos,
        photos,
        audios,
        items,
        bytesAdd,
      );
      this.db.run(
        `INSERT INTO daily_stats (day, jobs_done, videos, photos, audios, bytes, cache_hits)
         VALUES (?, 1, ?, ?, ?, ?, ?)
         ON CONFLICT(day) DO UPDATE SET
           jobs_done = jobs_done + 1, videos = videos + excluded.videos, photos = photos + excluded.photos,
           audios = audios + excluded.audios, bytes = bytes + excluded.bytes, cache_hits = cache_hits + excluded.cache_hits`,
        statsDay,
        videos,
        photos,
        audios,
        bytesAdd,
        hitsAdd,
      );
    });
  }

  recordFailure({ job, day, now = Date.now() }) {
    const statsDay = day || this.today(now);
    this.db.tx(() => {
      this.db.run('UPDATE users SET failed_count = failed_count + 1, updated_at = ? WHERE id = ?', now, job.user_id);
      this.db.run(
        `INSERT INTO platform_stats (platform, jobs_failed) VALUES (?, 1)
         ON CONFLICT(platform) DO UPDATE SET jobs_failed = jobs_failed + 1`,
        job.platform,
      );
      this.db.run(
        `INSERT INTO daily_stats (day, jobs_failed) VALUES (?, 1)
         ON CONFLICT(day) DO UPDATE SET jobs_failed = jobs_failed + 1`,
        statsDay,
      );
    });
  }

  logError({ userId = null, jobId = null, platform = null, code = null, type = null, message = null, context = null, now = Date.now() }) {
    this.db.run(
      `INSERT INTO error_logs (created_at, user_id, job_id, platform, code, type, message, context)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      now,
      userId,
      jobId,
      platform,
      code,
      type,
      String(message ?? '').slice(0, 1200),
      context ? String(context).slice(0, 2000) : null,
    );
    // Keep only the latest 2000 error rows.
    if (Math.random() < 0.05) {
      this.db.run('DELETE FROM error_logs WHERE id NOT IN (SELECT id FROM error_logs ORDER BY id DESC LIMIT 2000)');
    }
  }

  /** Lightweight global totals for the public /start statistics block. */
  publicTotals() {
    return this.db.get(
      `SELECT COUNT(*) AS users,
         COALESCE(SUM(requests_count), 0) AS requests,
         COALESCE(SUM(downloads_count), 0) AS downloads,
         COALESCE(SUM(videos_count), 0) AS videos,
         COALESCE(SUM(photos_count), 0) AS photos,
         COALESCE(SUM(audios_count), 0) AS audios,
         COALESCE(SUM(items_count), 0) AS items,
         COALESCE(SUM(bytes_total), 0) AS bytes
       FROM users`,
    );
  }

  aggregates() {
    const totals = this.db.get(
      `SELECT COUNT(*) AS users,
         COALESCE(SUM(CASE WHEN is_blocked = 1 THEN 1 ELSE 0 END), 0) AS blocked,
         COALESCE(SUM(requests_count), 0) AS requests,
         COALESCE(SUM(downloads_count), 0) AS downloads,
         COALESCE(SUM(failed_count), 0) AS failed,
         COALESCE(SUM(videos_count), 0) AS videos,
         COALESCE(SUM(photos_count), 0) AS photos,
         COALESCE(SUM(audios_count), 0) AS audios,
         COALESCE(SUM(items_count), 0) AS items,
         COALESCE(SUM(bytes_total), 0) AS bytes
       FROM users`,
    );
    const today = this.today();
    const todayStats =
      this.db.get('SELECT * FROM daily_stats WHERE day = ?', today) || {
        day: today,
        new_users: 0,
        jobs_done: 0,
        jobs_failed: 0,
        videos: 0,
        photos: 0,
        audios: 0,
        bytes: 0,
        cache_hits: 0,
      };
    return {
      totals,
      today: todayStats,
      platforms: this.db.all('SELECT * FROM platform_stats ORDER BY jobs_done DESC, jobs_failed DESC'),
      topUsers: this.db.all(
        `SELECT id, username, first_name, downloads_count, failed_count, videos_count, photos_count, audios_count, items_count, bytes_total
         FROM users ORDER BY items_count DESC, downloads_count DESC LIMIT 10`,
      ),
      recentErrors: this.db.all('SELECT * FROM error_logs ORDER BY id DESC LIMIT 15'),
      errors24h: this.db.get('SELECT COUNT(*) AS c FROM error_logs WHERE created_at > ?', Date.now() - 86400_000).c,
      recentDays: this.db.all('SELECT * FROM daily_stats ORDER BY day DESC LIMIT 7'),
    };
  }
}
