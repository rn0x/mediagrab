/**
 * Force-join membership verification with a short-lived in-memory cache.
 */
export class Subscriptions {
  constructor({ bot, db, logger }) {
    this.bot = bot;
    this.db = db;
    this.logger = logger;
    this.cache = new Map();
    this.timer = setInterval(() => this.prune(), 5 * 60_000);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  prune(now = Date.now()) {
    for (const [key, value] of this.cache) {
      if (value.until <= now) this.cache.delete(key);
    }
  }

  listChats() {
    return this.db.all('SELECT * FROM required_chats ORDER BY id ASC');
  }

  invalidate(userId = null) {
    if (userId === null) {
      this.cache.clear();
      return;
    }
    for (const key of this.cache.keys()) {
      if (key.startsWith(`${userId}:`)) this.cache.delete(key);
    }
  }

  async checkMembership(userId, { force = false } = {}) {
    const chats = this.listChats();
    if (chats.length === 0) return { ok: true, missing: [], chats: [] };
    const missing = [];
    for (const chat of chats) {
      const key = `${userId}:${chat.chat_id}`;
      const cached = this.cache.get(key);
      let isMember;
      if (!force && cached && cached.until > Date.now()) {
        isMember = cached.isMember;
      } else {
        try {
          const member = await this.bot.api.getChatMember(chat.chat_id, userId);
          isMember =
            ['creator', 'administrator', 'member'].includes(member.status) ||
            (member.status === 'restricted' && member.is_member === true);
          this.cache.set(key, { isMember, until: Date.now() + 60_000 });
        } catch (err) {
          // Misconfigured chat (bot not admin, chat deleted...): do not block users.
          this.logger.warn('getChatMember failed', { chatId: chat.chat_id, userId, error: err.message });
          isMember = true;
        }
      }
      if (!isMember) missing.push(chat);
    }
    return { ok: missing.length === 0, missing, chats };
  }
}
