import { Bot } from 'grammy';
import { upsertUser, resolveUserLanguage } from '../core/users.mjs';
import { escapeHtml, truncate } from '../util/format.mjs';
import { registerUserHandlers } from './handlers/user.mjs';
import { registerAdminHandlers } from './handlers/admin.mjs';
import { registerLinkHandler } from './handlers/link.mjs';
import { registerCallbackHandler } from './handlers/callbacks.mjs';
import { createAdminSessionMiddleware } from './handlers/admin-session.mjs';
import { t, availableLanguages, languageCodes, normalizeLanguage, defaultLanguage } from '../i18n/index.mjs';

export const BOT_SHORT_DESCRIPTION =
  'Download videos, photos and audio from YouTube, TikTok, Instagram, Snapchat, X and 1000+ sites. Fast and reliable.';
export const BOT_DESCRIPTION = [
  'Send a link from YouTube, TikTok, Instagram, Facebook, Pinterest, Snapchat, X and 1000+ sites.',
  '',
  '• Video, photos, audio, stories and albums',
  '• Smart content detection before download',
  '• Instant resend for cached links',
  '',
  'Send /start to begin.',
].join('\n');

export function createBotInstance(config) {
  return new Bot(config.botToken, {
    client: config.telegramApiRoot ? { apiRoot: config.telegramApiRoot } : undefined,
  });
}

export function setupBot(bot, deps) {
  // 1) Private chats only.
  bot.use(async (ctx, next) => {
    const chatType = ctx.chat?.type ?? ctx.callbackQuery?.message?.chat?.type;
    if (chatType !== 'private') return;
    if (ctx.from?.is_bot) return;
    await next();
  });

  // 2) Track/upsert the user on every update and resolve their UI language.
  bot.use(async (ctx, next) => {
    if (ctx.from) {
      try {
        ctx.userRow = upsertUser(deps.db, ctx.from, deps.settings.get('timezone'), Date.now(), {
          defaultLanguage: deps.settings.get('defaultLanguage'),
          autoDetect: deps.settings.get('autoDetectLanguage'),
        });
      } catch (err) {
        deps.logger.warn('upsert user failed', { error: err.message });
      }
      ctx.lang = normalizeLanguage(resolveUserLanguage(ctx.userRow, deps.settings)) || defaultLanguage();
    } else {
      ctx.lang = defaultLanguage();
    }
    await next();
  });

  // 3) Blocked users and temporary auto-blocks (admins bypass).
  bot.use(async (ctx, next) => {
    const uid = ctx.from?.id;
    if (!uid) return next();
    if (deps.config.adminIds.includes(uid)) return next();

    if (ctx.userRow?.is_blocked) {
      if (ctx.callbackQuery) {
        try {
          await ctx.api.answerCallbackQuery(ctx.callbackQuery.id, {
            text: t(ctx.lang, 'errors.USER_BLOCKED'),
            show_alert: true,
          });
        } catch {
          /* ignore */
        }
      }
      return;
    }

    const until = deps.limiter.isTempBlocked(uid);
    if (until > Date.now()) {
      if (ctx.callbackQuery) {
        try {
          await ctx.api.answerCallbackQuery(ctx.callbackQuery.id, {
            text: t(ctx.lang, 'link.temp_blocked', {
              minutes: Math.max(1, Math.ceil((until - Date.now()) / 60000)),
            }),
            show_alert: true,
          });
        } catch {
          /* ignore */
        }
      }
      return;
    }
    await next();
  });

  // 4) Admin multi-step input sessions (settings values, cookies upload, channels, broadcast).
  bot.use(createAdminSessionMiddleware(deps));

  // 5) Commands before the generic text handler (commands do not fall through).
  registerUserHandlers(bot, deps);
  registerAdminHandlers(bot, deps);
  registerLinkHandler(bot, deps);
  registerCallbackHandler(bot, deps);

  // 6) Global error boundary: log + notify admins (throttled, localized per admin).
  bot.catch(async (err) => {
    const e = err?.error || err;
    const ctx = err?.ctx;
    const detail = e?.stack || e?.message || String(e);
    deps.logger.error('bot error', {
      error: detail,
      updateId: ctx?.update?.update_id,
    });
    await deps.notifier
      .sendThrottledLocalized(
        `boterr:${String(e?.message || e).slice(0, 80)}`,
        (lang) => `${t(lang, 'admin.notify.bot_error_title')}\n${t(lang, 'admin.notify.detail', { detail: escapeHtml(truncate(detail, 600)) })}`,
        5 * 60_000,
      )
      .catch(() => {});
  });
}

export async function setBotCommands(bot, logger, fallbackLang = 'en') {
  const build = (lang) => [
    { command: 'start', description: t(lang, 'commands.start') },
    { command: 'stats', description: t(lang, 'commands.stats') },
    { command: 'language', description: t(lang, 'commands.language') },
    { command: 'admin', description: t(lang, 'commands.admin') },
  ];
  try {
    await bot.api.setMyCommands(build(fallbackLang));
    for (const meta of availableLanguages()) {
      await bot.api.setMyCommands(build(meta.code), { language_code: meta.code });
    }
  } catch (err) {
    logger?.warn?.('setMyCommands failed', { error: err.message });
  }
}

/** Keeps the Telegram bot short description and description in clean English (no brand decoration). */
export async function setBotProfile(bot, logger) {
  try {
    await bot.api.setMyShortDescription(BOT_SHORT_DESCRIPTION);
    await bot.api.setMyDescription(BOT_DESCRIPTION);
    for (const code of languageCodes()) {
      await bot.api.setMyShortDescription(BOT_SHORT_DESCRIPTION, { language_code: code });
      await bot.api.setMyDescription(BOT_DESCRIPTION, { language_code: code });
    }
  } catch (err) {
    logger?.warn?.('setMyProfile failed', { error: err.message });
  }
}
