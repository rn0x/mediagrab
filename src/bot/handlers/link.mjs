import { extractUrls, resolveShareUrl, analyzeLink } from '../../core/platforms.mjs';
import { createPendingRequest } from '../../core/requests.mjs';
import { getQuotaInfo } from '../../core/quota.mjs';
import { getQuotaFor, isAdmin, safeReply, safeSend } from '../helpers.mjs';
import * as texts from '../texts.mjs';
import * as kb from '../keyboards.mjs';
import { escapeHtml } from '../../util/format.mjs';
import { t } from '../../i18n/index.mjs';

export function registerLinkHandler(bot, deps) {
  bot.on('message:text', async (ctx) => {
    const uid = ctx.from.id;
    const lang = ctx.lang;
    const text = ctx.message.text || '';

    if (text.startsWith('/')) {
      await safeReply(ctx, t(lang, 'common.unknown_command'));
      return;
    }

    const urls = extractUrls(text);
    if (urls.length === 0) {
      await safeReply(ctx, t(lang, 'link.send_link'));
      return;
    }
    if (urls.length > 1) {
      await safeReply(ctx, t(lang, 'link.one_link'));
      return;
    }

    const settings = deps.settings.all();
    const admin = isAdmin(uid, deps);
    // Admins are exempt from user quotas, cooldowns, flood limits and maintenance mode.
    if (!admin) {
      const limit = deps.limiter.check(uid, {
        limit: Math.max(1, Number(settings.rateLimitPerMinute) || 6),
        windowMs: 60_000,
        cooldownMs: Math.max(0, Number(settings.cooldownSeconds) || 0) * 1000,
      });
      if (!limit.allowed) {
        if (limit.reason === 'cooldown') {
          await safeReply(ctx, t(lang, 'link.cooldown', { seconds: Math.max(1, Math.ceil(limit.retryAfterMs / 1000)) }));
          return;
        }
        const violation = deps.limiter.recordViolation(uid);
        if (violation.blocked) {
          const minutes = Math.round(violation.blockMs / 60000);
          await safeReply(ctx, t(lang, 'link.temp_blocked', { minutes }));
          await deps.notifier.sendLocalized((adminLang) =>
            [
              t(adminLang, 'admin.notify.auto_block_title'),
              t(adminLang, 'admin.notify.auto_block_body', {
                userId: uid,
                username: ctx.from.username
                  ? t(adminLang, 'admin.notify.username_part', { username: escapeHtml(ctx.from.username) })
                  : '',
                limit: settings.rateLimitPerMinute,
              }),
            ].join('\n'),
          );
        } else {
          await safeReply(ctx, t(lang, 'link.rate_limited', { seconds: Math.max(1, Math.ceil(limit.retryAfterMs / 1000)) }));
        }
        return;
      }

      if (settings.maintenanceMode) {
        await safeReply(ctx, escapeHtml(settings.maintenanceMessage));
        return;
      }
    }

    await ctx.replyWithChatAction('typing').catch(() => {});
    const raw = urls[0];
    let resolved = raw;
    try {
      resolved = await resolveShareUrl(raw);
    } catch {
      /* keep original URL */
    }

    const analysis = analyzeLink(resolved, lang);
    if (!analysis.ok) {
      await safeReply(ctx, escapeHtml(t(lang, `errors.${analysis.code}`)));
      return;
    }

    let quota;
    try {
      quota = await getQuotaFor(uid, deps);
    } catch {
      const info = getQuotaInfo({ db: deps.db, settings, userId: uid, isSubscribed: false });
      quota = {
        ...info,
        subscribed: false,
        membership: { ok: false, missing: [], chats: deps.subscriptions.listChats() },
        settings,
      };
    }

    const requestId = createPendingRequest(deps.db, {
      userId: uid,
      chatId: ctx.chat.id,
      url: analysis.canonicalUrl,
      normalizedUrl: analysis.canonicalUrl,
      platform: analysis.platform,
      ttlMs: 15 * 60_000,
    });

    const textOut = texts.linkCardText(lang, {
      platformName: analysis.platformName,
      url: analysis.canonicalUrl,
      quota,
    });
    const sent = await safeSend(deps.bot, ctx.chat.id, textOut, {
      reply_markup: kb.linkCardKeyboard(lang, requestId),
    });
    if (!sent) deps.logger.warn('failed to send link card', { userId: uid });
  });
}
