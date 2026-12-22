import { getQuotaInfo } from '../core/quota.mjs';

export function isAdmin(userId, deps) {
  return deps.config.adminIds.includes(userId);
}

export async function getQuotaFor(userId, deps, { force = false } = {}) {
  const settings = deps.settings.all();
  if (isAdmin(userId, deps)) {
    // Admins have unlimited downloads: no daily quota, no cooldown/rate limit, no per-user active-job cap.
    const info = getQuotaInfo({ db: deps.db, settings, userId, isSubscribed: false });
    return {
      ...info,
      used: 0,
      limit: null,
      remaining: Infinity,
      unlimited: true,
      subscribed: false,
      membership: { ok: true, missing: [], chats: deps.subscriptions.listChats() },
      settings,
    };
  }
  let membership;
  try {
    membership = await deps.subscriptions.checkMembership(userId, { force });
  } catch (err) {
    deps.logger.warn('membership check failed', { error: err.message });
    membership = { ok: false, missing: [], chats: deps.subscriptions.listChats() };
  }
  const chats = membership.chats || deps.subscriptions.listChats();
  const isSubscribed = chats.length > 0 && membership.ok;
  const info = getQuotaInfo({ db: deps.db, settings, userId, isSubscribed });
  return { ...info, subscribed: isSubscribed, membership: { ...membership, chats }, settings };
}

export async function safeAnswer(ctx, text = '', opts = {}) {
  try {
    await ctx.api.answerCallbackQuery(ctx.callbackQuery.id, {
      text: text ? String(text).slice(0, 190) : undefined,
      show_alert: Boolean(opts.show_alert),
    });
    return true;
  } catch {
    return false;
  }
}

export async function safeReply(ctx, text, extra = {}) {
  try {
    return await ctx.reply(text, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...extra,
    });
  } catch {
    return null;
  }
}

export async function safeSend(bot, chatId, text, extra = {}) {
  try {
    return await bot.api.sendMessage(chatId, text, {
      parse_mode: 'HTML',
      link_preview_options: { is_disabled: true },
      ...extra,
    });
  } catch {
    return null;
  }
}

export function memoryMb() {
  const m = process.memoryUsage();
  return {
    rss: Math.round(m.rss / 1048576),
    heapUsed: Math.round(m.heapUsed / 1048576),
    heapTotal: Math.round(m.heapTotal / 1048576),
    external: Math.round(m.external / 1048576),
  };
}
