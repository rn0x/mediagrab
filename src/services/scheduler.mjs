import fs from 'node:fs';
import { cleanupPendingRequests } from '../core/requests.mjs';
import { dayKey } from '../util/time.mjs';
import { logger as rootLogger } from '../logger.mjs';

/**
 * Periodic maintenance: heartbeat, cache expiry (24h default), stale rows cleanup,
 * and scheduled tool updates (yt-dlp / gallery-dl / deno / ffmpeg).
 */
export class Scheduler {
  constructor({ config, db, cache, tools, settings, logger = rootLogger }) {
    this.config = config;
    this.db = db;
    this.cache = cache;
    this.tools = tools;
    this.settings = settings;
    this.log = logger.child ? logger.child('scheduler') : logger;
    this.timers = [];
    this.startedAt = Date.now();
  }

  start() {
    this.writeHeartbeat();
    this.timers.push(setInterval(() => this.writeHeartbeat(), 10_000));
    this.timers.push(setTimeout(() => this.cleanup().catch(() => {}), 15_000));
    this.timers.push(setInterval(() => this.cleanup().catch((err) => this.log.warn('cleanup failed', { error: err.message })), 10 * 60_000));
    this.timers.push(setTimeout(() => this._updateTick(), 60_000));
    this.timers.push(setInterval(() => this._updateTick(), 30 * 60_000));
    for (const timer of this.timers) timer.unref?.();
  }

  stop() {
    for (const timer of this.timers) {
      clearTimeout(timer);
      clearInterval(timer);
    }
    this.timers = [];
  }

  writeHeartbeat() {
    try {
      fs.writeFileSync(this.config.heartbeatFile, String(Date.now()));
    } catch {
      /* ignore heartbeat write errors */
    }
  }

  async _updateTick() {
    try {
      const result = await this.tools.tick();
      if (result) {
        this.log.info('scheduled tools check finished', {
          updated: result.updated,
          errors: result.errors,
        });
      }
    } catch (err) {
      this.log.warn('tools update tick failed', { error: err.message });
    }
  }

  async cleanup(now = Date.now()) {
    const removedCache = await this.cache.cleanup(now);
    cleanupPendingRequests(this.db, now);
    this.db.run('DELETE FROM error_logs WHERE created_at < ?', now - 30 * 86400_000);
    this.db.run('DELETE FROM admin_sessions WHERE updated_at < ?', now - 86400_000);
    this.db.run("DELETE FROM jobs WHERE status IN ('done','failed') AND finished_at IS NOT NULL AND finished_at < ?", now - 30 * 86400_000);
    const tz = this.settings.get('timezone');
    this.db.run('DELETE FROM quota_usage WHERE day < ?', dayKey(now - 14 * 86400_000, tz));
    if (removedCache > 0) this.log.info('expired media cache entries removed', { count: removedCache });
    return { removedCache };
  }
}
