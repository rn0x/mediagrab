import { getUserLanguage } from '../core/users.mjs';
import { formatDateTime } from '../util/format.mjs';

/**
 * Sends admin notifications with per-key throttling to avoid spam.
 * Localized notifications use sendLocalized(buildFn): buildFn(lang) is evaluated
 * per admin using that admin's own language preference.
 */
export class Notifier {
  constructor({ bot, adminIds, logger, timezone = 'Asia/Riyadh', db = null, settings = null }) {
    this.bot = bot;
    this.adminIds = adminIds;
    this.log = logger;
    this.timezone = timezone;
    this.db = db;
    this.settings = settings;
    this.lastSent = new Map();
    this.timer = setInterval(() => this.prune(), 10 * 60_000);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  prune(now = Date.now()) {
    const cutoff = now - 6 * 3600_000;
    for (const [key, ts] of this.lastSent) {
      if (ts < cutoff) this.lastSent.delete(key);
    }
  }

  _langFor(adminId) {
    if (this.db && this.settings) {
      try {
        return getUserLanguage(this.db, adminId, this.settings);
      } catch {
        /* fall through */
      }
    }
    return 'en';
  }

  async _sendTo(adminId, text, extra) {
    try {
      await this.bot.api.sendMessage(adminId, text, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        ...extra,
      });
      return true;
    } catch (err) {
      this.log?.warn?.('notify admin failed', { adminId, error: err.message });
      return false;
    }
  }

  /** Sends the same pre-formatted text to all admins. */
  async send(text, extra = {}) {
    let sent = 0;
    for (const adminId of this.adminIds) {
      if (await this._sendTo(adminId, text, extra)) sent += 1;
    }
    return sent;
  }

  /** Sends a localized message: build(lang) -> HTML string, evaluated per admin. */
  async sendLocalized(build, extra = {}) {
    let sent = 0;
    for (const adminId of this.adminIds) {
      let text;
      try {
        text = typeof build === 'function' ? build(this._langFor(adminId)) : String(build);
      } catch (err) {
        this.log?.warn?.('notify build failed', { adminId, error: err.message });
        continue;
      }
      if (!text) continue;
      if (await this._sendTo(adminId, text, extra)) sent += 1;
    }
    return sent;
  }

  async sendThrottled(key, text, ttlMs = 10 * 60_000) {
    const now = Date.now();
    const last = this.lastSent.get(key) || 0;
    if (now - last < ttlMs) return 0;
    this.lastSent.set(key, now);
    if (this.lastSent.size > 500) this.prune(now);
    return this.send(text);
  }

  async sendThrottledLocalized(key, build, ttlMs = 10 * 60_000) {
    const now = Date.now();
    const last = this.lastSent.get(key) || 0;
    if (now - last < ttlMs) return 0;
    this.lastSent.set(key, now);
    if (this.lastSent.size > 500) this.prune(now);
    return this.sendLocalized(build);
  }
}

export function formatNotifyTime(ts, timezone) {
  return formatDateTime(ts, timezone);
}
