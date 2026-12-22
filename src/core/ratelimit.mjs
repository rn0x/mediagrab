/**
 * In-memory sliding-window rate limiter with cooldown, violation tracking and
 * temporary auto-blocks. All maps are pruned periodically to avoid memory leaks.
 */
export class RateLimiter {
  constructor({ logger = null } = {}) {
    this.logger = logger;
    this.windows = new Map();
    this.violations = new Map();
    this.tempBlocks = new Map();
    this.timer = setInterval(() => this.prune(), 60_000);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  prune(now = Date.now()) {
    for (const [key, value] of this.windows) {
      if (value.lastSeen < now - 10 * 60_000) this.windows.delete(key);
    }
    for (const [key, value] of this.violations) {
      if (value.last < now - 10 * 60_000) this.violations.delete(key);
    }
    for (const [key, until] of this.tempBlocks) {
      if (until <= now) this.tempBlocks.delete(key);
    }
  }

  isTempBlocked(userId) {
    const until = this.tempBlocks.get(userId) || 0;
    if (until > Date.now()) return until;
    if (until) this.tempBlocks.delete(userId);
    return 0;
  }

  tempBlock(userId, ms) {
    this.tempBlocks.set(userId, Date.now() + ms);
  }

  unblock(userId) {
    this.tempBlocks.delete(userId);
    this.violations.delete(userId);
  }

  /**
   * @returns {{allowed: boolean, reason?: string, retryAfterMs?: number}}
   */
  check(userId, { limit, windowMs = 60_000, cooldownMs = 0 }) {
    const now = Date.now();
    const blockedUntil = this.isTempBlocked(userId);
    if (blockedUntil) {
      return { allowed: false, reason: 'temp_block', retryAfterMs: blockedUntil - now };
    }

    let win = this.windows.get(userId);
    if (!win) {
      win = { times: [], lastAttempt: 0, lastSeen: now };
      this.windows.set(userId, win);
    }
    win.lastSeen = now;
    win.times = win.times.filter((t) => now - t < windowMs);

    if (cooldownMs > 0 && win.lastAttempt > 0 && now - win.lastAttempt < cooldownMs) {
      return { allowed: false, reason: 'cooldown', retryAfterMs: cooldownMs - (now - win.lastAttempt) };
    }
    if (win.times.length >= limit) {
      const oldest = win.times[0];
      return { allowed: false, reason: 'rate_limit', retryAfterMs: Math.max(1000, windowMs - (now - oldest)) };
    }

    win.times.push(now);
    win.lastAttempt = now;
    return { allowed: true };
  }

  recordViolation(userId, { maxViolations = 5, windowMs = 10 * 60_000, blockMs = 10 * 60_000 } = {}) {
    const now = Date.now();
    let entry = this.violations.get(userId);
    if (!entry || now - entry.last > windowMs) entry = { count: 0, last: now };
    entry.count += 1;
    entry.last = now;
    this.violations.set(userId, entry);
    if (entry.count >= maxViolations) {
      this.tempBlocks.set(userId, now + blockMs);
      this.violations.delete(userId);
      return { count: entry.count, blocked: true, blockMs };
    }
    return { count: entry.count, blocked: false };
  }
}
