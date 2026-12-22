import { EventEmitter } from 'node:events';

/**
 * SQLite-backed persistent job queue.
 * States: queued -> processing -> done | failed
 *         waiting (duplicate of an in-flight cache_key) -> done | failed, or promoted to queued
 * Every state transition is durable, so a crash/restart never loses accepted requests.
 */
export class JobQueue extends EventEmitter {
  constructor({ db, logger }) {
    super();
    this.setMaxListeners(50);
    this.db = db;
    this.logger = logger;
  }

  enqueue({
    userId,
    chatId,
    url,
    normalizedUrl,
    platform,
    mode,
    cacheKey,
    statusMessageId = null,
    quotaDay,
    quotaLimit,
    pendingRequestId = null,
    maxActivePerUser = 2,
    maxQueueSize = 200,
    hasFreshCache = false,
    skipQuota = false,
    skipUserLimit = false,
    now = Date.now(),
  }) {
    let result;
    try {
      result = this.db.tx(() => {
        if (pendingRequestId) {
          const req = this.db.get('SELECT * FROM pending_requests WHERE id = ?', pendingRequestId);
          if (!req || req.user_id !== userId) return { ok: false, reason: 'pending_missing' };
          if (req.used_at) return { ok: false, reason: 'pending_used' };
          if (req.expires_at <= now) return { ok: false, reason: 'pending_expired' };
        }

        if (!skipUserLimit) {
          const activeUser = this.db.get(
            "SELECT COUNT(*) AS c FROM jobs WHERE user_id = ? AND status IN ('queued','processing','waiting')",
            userId,
          ).c;
          if (activeUser >= maxActivePerUser) {
            return { ok: false, reason: 'user_limit', active: activeUser, limit: maxActivePerUser };
          }
        }

        const queueSize = this.db.get(
          "SELECT COUNT(*) AS c FROM jobs WHERE status IN ('queued','processing','waiting')",
        ).c;
        if (queueSize >= maxQueueSize) {
          return { ok: false, reason: 'queue_full', queueSize, limit: maxQueueSize };
        }

        if (!skipQuota) {
          const used = this.db.get('SELECT used FROM quota_usage WHERE user_id = ? AND day = ?', userId, quotaDay)?.used || 0;
          if (used >= quotaLimit) {
            return { ok: false, reason: 'quota', used, limit: quotaLimit };
          }

          this.db.run(
            `INSERT INTO quota_usage (user_id, day, used) VALUES (?, ?, 1)
             ON CONFLICT(user_id, day) DO UPDATE SET used = used + 1`,
            userId,
            quotaDay,
          );
        }

        let parentJobId = null;
        let status = 'queued';
        if (!hasFreshCache) {
          const parent = this.db.get(
            "SELECT id FROM jobs WHERE cache_key = ? AND status IN ('queued','processing') ORDER BY id ASC LIMIT 1",
            cacheKey,
          );
          if (parent) {
            parentJobId = parent.id;
            status = 'waiting';
          }
        }

        const info = this.db.run(
          `INSERT INTO jobs
             (user_id, chat_id, status, url, normalized_url, platform, mode, cache_key, parent_job_id, quota_day,
              status_message_id, created_at, next_attempt_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          userId,
          chatId,
          status,
          url,
          normalizedUrl,
          platform,
          mode,
          cacheKey,
          parentJobId,
          skipQuota ? null : quotaDay,
          statusMessageId,
          now,
          now,
        );

        if (pendingRequestId) {
          const upd = this.db.run('UPDATE pending_requests SET used_at = ? WHERE id = ? AND used_at IS NULL', now, pendingRequestId);
          if (Number(upd.changes) !== 1) {
            const err = new Error('pending request used concurrently');
            err.code = 'PENDING_RACE';
            throw err;
          }
        }

        const job = this.db.get('SELECT * FROM jobs WHERE id = ?', Number(info.lastInsertRowid));
        return { ok: true, job, duplicate: status === 'waiting', parentJobId };
      });
    } catch (err) {
      if (err?.code === 'PENDING_RACE') return { ok: false, reason: 'pending_used' };
      throw err;
    }

    if (result.ok) this.notify();
    return result;
  }

  /** Atomically claims the next eligible queued job (increments attempts). */
  claimNext(now = Date.now()) {
    return this.db.tx(() => {
      const next = this.db.get(
        `SELECT * FROM jobs
         WHERE status = 'queued' AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
         ORDER BY priority DESC, id ASC LIMIT 1`,
        now,
      );
      if (!next) return null;
      const info = this.db.run(
        `UPDATE jobs SET status = 'processing', started_at = ?, attempts = attempts + 1, progress = 0, progress_text = NULL
         WHERE id = ? AND status = 'queued'`,
        now,
        next.id,
      );
      if (Number(info.changes) !== 1) return null;
      return this.db.get('SELECT * FROM jobs WHERE id = ?', next.id);
    });
  }

  getJob(jobId) {
    return this.db.get('SELECT * FROM jobs WHERE id = ?', jobId) || null;
  }

  setStatusMessage(jobId, messageId) {
    this.db.run('UPDATE jobs SET status_message_id = ? WHERE id = ?', messageId, jobId);
  }

  complete(
    jobId,
    { result = null, mediaType = null, itemCount = 0, totalBytes = 0, counts = {}, now = Date.now() } = {},
  ) {
    const job = this.getJob(jobId);
    if (!job) return null;
    const started = job.started_at || job.created_at;
    this.db.run(
      `UPDATE jobs SET status = 'done', finished_at = ?, duration_ms = ?, result_json = ?, media_type = ?, item_count = ?,
         total_bytes = ?, videos_count = ?, photos_count = ?, audios_count = ?, error_code = NULL, error_type = NULL,
         error_message = NULL, progress = 100
       WHERE id = ?`,
      now,
      Math.max(0, now - started),
      result ? JSON.stringify(result) : null,
      mediaType,
      itemCount || 0,
      totalBytes || 0,
      counts.videos || 0,
      counts.photos || 0,
      counts.audios || 0,
      jobId,
    );
    return this.getJob(jobId);
  }

  scheduleRetry(jobId, { code, type, message, delayMs, now = Date.now() } = {}) {
    this.db.run(
      `UPDATE jobs SET status = 'queued', next_attempt_at = ?, error_code = ?, error_type = ?, error_message = ?,
         progress = 0, progress_text = NULL, started_at = NULL
       WHERE id = ? AND status = 'processing'`,
      now + Math.max(0, delayMs || 0),
      code || null,
      type || null,
      message || null,
      jobId,
    );
    this.notify();
  }

  requeueForShutdown(jobId, now = Date.now()) {
    this.db.run(
      `UPDATE jobs SET status = 'queued', started_at = NULL, attempts = CASE WHEN attempts > 0 THEN attempts - 1 ELSE 0 END,
         next_attempt_at = ?, progress = 0, progress_text = NULL
       WHERE id = ? AND status = 'processing'`,
      now,
      jobId,
    );
    this.notify();
  }

  fail(jobId, { code, type, message, now = Date.now() } = {}) {
    const job = this.getJob(jobId);
    if (!job) return null;
    this.db.run(
      `UPDATE jobs SET status = 'failed', finished_at = ?, error_code = ?, error_type = ?, error_message = ?, progress = 0
       WHERE id = ?`,
      now,
      code || null,
      type || null,
      message || null,
      jobId,
    );
    return this.getJob(jobId);
  }

  setError(jobId, { code, type, message } = {}) {
    this.db.run('UPDATE jobs SET error_code = ?, error_type = ?, error_message = ? WHERE id = ?', code || null, type || null, message || null, jobId);
  }

  /**
   * Atomically marks the job's quota as refunded. Returns true only once per job.
   */
  claimRefund(jobId) {
    return this.db.tx(() => {
      const job = this.db.get('SELECT * FROM jobs WHERE id = ?', jobId);
      if (!job || job.refunded || !job.quota_day) return false;
      const info = this.db.run('UPDATE jobs SET refunded = 1 WHERE id = ? AND refunded = 0', jobId);
      if (Number(info.changes) !== 1) return false;
      this.db.run(
        `UPDATE quota_usage SET used = CASE WHEN used > 0 THEN used - 1 ELSE 0 END WHERE user_id = ? AND day = ?`,
        job.user_id,
        job.quota_day,
      );
      return true;
    });
  }

  /**
   * Crash recovery: processing jobs go back to queued; waiting jobs with no active parent become queued.
   */
  recover(now = Date.now()) {
    return this.db.tx(() => {
      const stuck = this.db.all(
        `SELECT j.id FROM jobs j
         WHERE j.status = 'waiting' AND (j.parent_job_id IS NULL OR NOT EXISTS (
           SELECT 1 FROM jobs p WHERE p.id = j.parent_job_id AND p.status IN ('queued','processing')
         ))`,
      );
      for (const row of stuck) {
        this.db.run(
          "UPDATE jobs SET status = 'queued', parent_job_id = NULL, next_attempt_at = ? WHERE id = ? AND status = 'waiting'",
          now,
          row.id,
        );
      }
      const proc = this.db.run(
        "UPDATE jobs SET status = 'queued', parent_job_id = NULL, started_at = NULL, next_attempt_at = ?, progress = 0, progress_text = NULL WHERE status = 'processing'",
        now,
      );
      return { promotedWaiting: stuck.length, requeuedProcessing: Number(proc.changes) };
    });
  }

  getWaiting(parentJobId) {
    return this.db.all("SELECT * FROM jobs WHERE status = 'waiting' AND parent_job_id = ? ORDER BY id ASC", parentJobId);
  }

  promoteWaiter(waiterId, now = Date.now()) {
    const info = this.db.run(
      "UPDATE jobs SET status = 'queued', parent_job_id = NULL, next_attempt_at = ? WHERE id = ? AND status = 'waiting'",
      now,
      waiterId,
    );
    if (Number(info.changes) === 1) this.notify();
    return Number(info.changes) === 1;
  }

  setProgress(jobId, progress, text = null) {
    this.db.run('UPDATE jobs SET progress = ?, progress_text = ? WHERE id = ?', progress, text, jobId);
  }

  countByStatus() {
    const rows = this.db.all('SELECT status, COUNT(*) AS c FROM jobs GROUP BY status');
    const out = { queued: 0, processing: 0, waiting: 0, done: 0, failed: 0 };
    for (const row of rows) out[row.status] = row.c;
    return out;
  }

  countActiveForUser(userId) {
    return this.db.get(
      "SELECT COUNT(*) AS c FROM jobs WHERE user_id = ? AND status IN ('queued','processing','waiting')",
      userId,
    ).c;
  }

  waitForWork(timeoutMs = 800) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.off('wake', finish);
        resolve();
      };
      const timer = setTimeout(finish, timeoutMs);
      this.once('wake', finish);
    });
  }

  notify() {
    this.emit('wake');
  }
}
