import fs from 'node:fs';
import path from 'node:path';
import { GrammyError } from 'grammy';
import { SETTING_SCHEMA, SETTING_KEYS, describeSettingValue, settingLabel } from '../../core/settings.mjs';
import { setUserBlocked, getUser, listBroadcastRecipients, countBroadcastRecipients, getUserLanguage } from '../../core/users.mjs';
import { setSession, getSession, clearSession } from '../../core/sessions.mjs';
import { validateBroadcastDraft, sendBroadcastContent } from '../../core/broadcast.mjs';
import { getQuotaFor, isAdmin, safeAnswer, safeSend, memoryMb } from '../helpers.mjs';
import * as texts from '../texts.mjs';
import * as kb from '../keyboards.mjs';
import { editMessageSafe, describeTelegramError } from '../../download/deliver.mjs';
import { escapeHtml, truncate } from '../../util/format.mjs';
import { t, normalizeLanguage, defaultLanguage } from '../../i18n/index.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function buildHomePanel(deps, lang) {
  const settings = deps.settings.all();
  const queueCounts = deps.queue.countByStatus();
  const cacheStats = await deps.cache.stats();
  return {
    text: texts.adminHomeText(lang, {
      queueCounts,
      memory: memoryMb(),
      uptimeSeconds: Math.floor((Date.now() - deps.startedAt) / 1000),
      settings,
      cacheStats,
    }),
    keyboard: kb.adminHomeKeyboard(lang, { maintenance: Boolean(settings.maintenanceMode) }),
  };
}

function cookieStatuses(deps, lang) {
  const tz = deps.settings.get('timezone');
  return texts.COOKIE_PLATFORMS.map((platform) => {
    const file = path.join(deps.config.cookiesDir, `${platform}.txt`);
    let exists = false;
    let size = 0;
    let mtime = null;
    try {
      const st = fs.statSync(file);
      exists = st.isFile() && st.size > 0;
      size = st.size;
      mtime = st.mtimeMs;
    } catch {
      /* missing */
    }
    return { platform, name: t(lang, `platforms.${platform}`), exists, size, mtime, timezone: tz };
  });
}

async function editPanel(ctx, deps, text, keyboard) {
  const chatId = ctx.callbackQuery?.message?.chat?.id;
  const messageId = ctx.callbackQuery?.message?.message_id;
  if (!chatId || !messageId) return;
  const safeText = text.length > 4000 ? `${text.slice(0, 3990)}…` : text;
  await editMessageSafe(deps.bot, chatId, messageId, safeText, { reply_markup: keyboard });
}

async function sendPrompt(ctx, deps, text, lang) {
  const chatId = ctx.callbackQuery?.message?.chat?.id || ctx.chat?.id;
  if (!chatId) return;
  await safeSend(deps.bot, chatId, text, { reply_markup: kb.sessionCancelKeyboard(lang) });
}

export async function runBroadcast(bot, deps, adminId, draft) {
  const recipients = listBroadcastRecipients(deps.db);
  let sent = 0;
  let failed = 0;
  let blocked = 0;
  for (const userId of recipients) {
    try {
      await sendBroadcastContent(bot.api, userId, draft);
      sent += 1;
    } catch (err) {
      if (err instanceof GrammyError && err.error_code === 429) {
        const wait = Math.min(60, Number(err.parameters?.retry_after) || 3);
        await sleep((wait + 1) * 1000);
        try {
          await sendBroadcastContent(bot.api, userId, draft);
          sent += 1;
        } catch (err2) {
          if (err2 instanceof GrammyError && err2.error_code === 403) {
            setUserBlocked(deps.db, userId, true, 'broadcast blocked');
            blocked += 1;
          } else {
            failed += 1;
          }
        }
      } else if (err instanceof GrammyError && err.error_code === 403) {
        setUserBlocked(deps.db, userId, true, 'broadcast blocked');
        blocked += 1;
      } else {
        failed += 1;
      }
    }
    await sleep(45);
  }
  const adminLang = normalizeLanguage(getUserLanguage(deps.db, adminId, deps.settings)) || defaultLanguage();
  await safeSend(
    bot,
    adminId,
    texts.broadcastReportText(adminLang, { total: recipients.length, sent, failed, blocked }),
  );
  deps.logger.info('broadcast finished', {
    adminId,
    kind: draft?.kind || 'unknown',
    total: recipients.length,
    sent,
    failed,
    blocked,
  });
}

export async function handleAdminCallback(ctx, deps) {
  const uid = ctx.from.id;
  const lang = ctx.lang;
  if (!isAdmin(uid, deps)) {
    await safeAnswer(ctx, t(lang, 'common.not_authorized'), { show_alert: true });
    return;
  }
  const data = ctx.callbackQuery.data || '';
  const parts = data.split(':');
  const action = parts[1] === 'cookie' ? 'cookies' : parts[1];
  const sub = parts[2];
  const arg = parts[3];
  const chatId = ctx.callbackQuery.message?.chat?.id;

  const openCookiesList = async (alertText = '') => {
    await safeAnswer(ctx, alertText);
    const statuses = cookieStatuses(deps, lang);
    await editPanel(ctx, deps, texts.adminCookiesText(lang, statuses), kb.cookiesKeyboard(lang, statuses));
  };

  const openCookieDetail = async (platform) => {
    const st = cookieStatuses(deps, lang).find((s) => s.platform === platform);
    if (!st) {
      await safeAnswer(ctx, t(lang, 'admin.cookies.unknown_platform'));
      return;
    }
    await safeAnswer(ctx);
    await editPanel(ctx, deps, texts.cookieDetailText(lang, st), kb.cookieDetailKeyboard(lang, platform, st.exists));
  };

  const startCookieUpload = async (platform) => {
    if (!texts.COOKIE_PLATFORMS.includes(platform)) {
      await safeAnswer(ctx, t(lang, 'admin.cookies.unknown_platform'));
      return;
    }
    const pName = t(lang, `platforms.${platform}`);
    setSession(deps.db, uid, `cookie:${platform}`);
    await safeAnswer(ctx);
    await sendPrompt(
      ctx,
      deps,
      `${t(lang, 'admin.cookies.prompt_title', { name: escapeHtml(pName) })}\n\n${t(lang, 'admin.cookies.prompt_body')}`,
      lang,
    );
  };

  const deleteCookieFile = async (platform) => {
    if (!texts.COOKIE_PLATFORMS.includes(platform)) {
      await safeAnswer(ctx, t(lang, 'admin.cookies.unknown_platform'));
      return;
    }
    const file = path.join(deps.config.cookiesDir, `${platform}.txt`);
    await fs.promises.rm(file, { force: true }).catch(() => {});
    const st = cookieStatuses(deps, lang).find((s) => s.platform === platform);
    await safeAnswer(ctx, t(lang, 'admin.cookies.deleted_alert'));
    if (st) {
      await editPanel(ctx, deps, texts.cookieDetailText(lang, st), kb.cookieDetailKeyboard(lang, platform, false));
    } else {
      await openCookiesList();
    }
  };

  const handle = async () => {
    switch (action) {
      case 'noop':
        await safeAnswer(ctx);
        return;

      case 'home': {
        await safeAnswer(ctx);
        const panel = await buildHomePanel(deps, lang);
        await editPanel(ctx, deps, panel.text, panel.keyboard);
        return;
      }

      case 'sesscancel': {
        clearSession(deps.db, uid);
        await safeAnswer(ctx, t(lang, 'admin.toast.cancelled'));
        if (chatId && ctx.callbackQuery.message?.message_id) {
          await editMessageSafe(deps.bot, chatId, ctx.callbackQuery.message.message_id, t(lang, 'admin.session.cancelled_text'), {
            reply_markup: { inline_keyboard: [] },
          });
        }
        return;
      }

      case 'maint': {
        const next = !deps.settings.get('maintenanceMode');
        deps.settings.set('maintenanceMode', next);
        await safeAnswer(ctx, t(lang, next ? 'admin.toast.maint_on' : 'admin.toast.maint_off'));
        const panel = await buildHomePanel(deps, lang);
        await editPanel(ctx, deps, panel.text, panel.keyboard);
        return;
      }

      case 'stats': {
        await safeAnswer(ctx);
        await ctx.replyWithChatAction('typing').catch(() => {});
        const agg = deps.stats.aggregates();
        const queueCounts = deps.queue.countByStatus();
        const cacheStats = await deps.cache.stats();
        const status = deps.tools.getStatus();
        const text = texts.adminStatsText(lang, {
          agg,
          queueCounts,
          cacheStats,
          status,
          memory: memoryMb(),
          uptimeSeconds: Math.floor((Date.now() - deps.startedAt) / 1000),
        });
        await editPanel(ctx, deps, text, kb.backKeyboard(lang, 'ad:home'));
        return;
      }

      case 'users': {
        await safeAnswer(ctx);
        const agg = deps.stats.aggregates();
        await editPanel(ctx, deps, texts.adminUsersText(lang, agg), kb.backKeyboard(lang, 'ad:home'));
        return;
      }

      case 'settings': {
        await safeAnswer(ctx);
        const page = Math.max(0, Number.parseInt(sub || '0', 10) || 0);
        const settings = deps.settings.all();
        const pageSize = 8;
        const keyboard = kb.settingsKeyboard(lang, SETTING_KEYS, {
          page,
          pageSize,
          describe: (key) => ({ label: settingLabel(lang, key), value: describeSettingValue(key, settings[key], lang) }),
        });
        await editPanel(ctx, deps, texts.adminSettingsText(lang, { settings, page, pageSize }), keyboard);
        return;
      }

      case 'set': {
        const key = sub;
        if (!key || !SETTING_SCHEMA[key]) {
          await safeAnswer(ctx, t(lang, 'admin.session.unknown_setting_short'));
          return;
        }
        setSession(deps.db, uid, `set:${key}`);
        await safeAnswer(ctx);
        await sendPrompt(ctx, deps, texts.settingPromptText(lang, key, deps.settings.get(key)), lang);
        return;
      }

      case 'chats': {
        if (sub === 'add') {
          setSession(deps.db, uid, 'chat_add');
          await safeAnswer(ctx);
          await sendPrompt(ctx, deps, t(lang, 'admin.chats.add_prompt'), lang);
          return;
        }
        if (sub === 'del') {
          const rowId = Number(arg);
          if (Number.isSafeInteger(rowId)) {
            deps.db.run('DELETE FROM required_chats WHERE id = ?', rowId);
            deps.subscriptions.invalidate();
            await safeAnswer(ctx, t(lang, 'admin.chats.deleted_alert'));
          } else {
            await safeAnswer(ctx, t(lang, 'admin.chats.invalid_id'));
          }
          const chats = deps.subscriptions.listChats();
          await editPanel(ctx, deps, texts.adminChatsText(lang, chats, deps.settings.all()), kb.chatsKeyboard(lang, chats));
          return;
        }
        await safeAnswer(ctx);
        const chats = deps.subscriptions.listChats();
        await editPanel(ctx, deps, texts.adminChatsText(lang, chats, deps.settings.all()), kb.chatsKeyboard(lang, chats));
        return;
      }

      case 'cookies': {
        // New flow: ad:cookies -> list, ad:cookie:<platform> -> detail panel.
        // Legacy buttons from older messages: ad:cookie:set:<p> / ad:cookie:del:<p>.
        if (sub === 'set' && arg) return startCookieUpload(arg);
        if (sub === 'del' && arg) return deleteCookieFile(arg);
        if (sub && !arg) return openCookieDetail(sub);
        return openCookiesList();
      }

      case 'cset': {
        return startCookieUpload(sub);
      }

      case 'cdel': {
        return deleteCookieFile(sub);
      }

      case 'tools': {
        if (sub === 'update') {
          if (deps.tools._updating) {
            await safeAnswer(ctx, t(lang, 'admin.tools.already_updating'));
            return;
          }
          await safeAnswer(ctx, t(lang, 'admin.tools.update_started'));
          void (async () => {
            try {
              const result = await deps.tools.checkForUpdates({ manual: true, ffmpeg: true });
              const adminLang = normalizeLanguage(getUserLanguage(deps.db, uid, deps.settings)) || defaultLanguage();
              await safeSend(deps.bot, chatId || uid, texts.toolsUpdateReportText(adminLang, result));
            } catch (err) {
              const adminLang = normalizeLanguage(getUserLanguage(deps.db, uid, deps.settings)) || defaultLanguage();
              await safeSend(deps.bot, chatId || uid, t(adminLang, 'admin.tools.update_failed', { error: escapeHtml(err.message) }));
            }
          })();
          return;
        }
        await safeAnswer(ctx);
        await deps.tools.getVersions(true).catch(() => {});
        const status = deps.tools.getStatus();
        await editPanel(
          ctx,
          deps,
          texts.adminToolsText(lang, { status, settings: deps.settings.all(), timezone: deps.settings.get('timezone') }),
          kb.toolsKeyboard(lang),
        );
        return;
      }

      case 'cache': {
        if (sub === 'clear') {
          const removed = await deps.cache.clearAll();
          await safeAnswer(ctx, t(lang, 'admin.cache.cleared_alert', { count: removed }));
        } else {
          await safeAnswer(ctx);
        }
        const cacheStats = await deps.cache.stats();
        await editPanel(ctx, deps, texts.adminCacheText(lang, cacheStats), kb.cacheKeyboard(lang));
        return;
      }

      case 'errors': {
        await safeAnswer(ctx);
        const rows = deps.db.all('SELECT * FROM error_logs ORDER BY id DESC LIMIT 15');
        await editPanel(ctx, deps, texts.adminErrorsText(lang, rows, deps.settings.get('timezone')), kb.backKeyboard(lang, 'ad:home'));
        return;
      }

      case 'blocked': {
        const users = deps.db.all('SELECT * FROM users WHERE is_blocked = 1 ORDER BY updated_at DESC LIMIT 20');
        await safeAnswer(ctx);
        await editPanel(ctx, deps, texts.adminBlockedText(lang, users), kb.blockedKeyboard(lang, users));
        return;
      }

      case 'unblock': {
        const targetId = Number(sub);
        if (Number.isSafeInteger(targetId)) {
          setUserBlocked(deps.db, targetId, false);
          deps.limiter.unblock(targetId);
          await safeAnswer(ctx, t(lang, 'admin.blocked.unblocked_alert'));
        } else {
          await safeAnswer(ctx, t(lang, 'admin.blocked.invalid_id'));
        }
        const users = deps.db.all('SELECT * FROM users WHERE is_blocked = 1 ORDER BY updated_at DESC LIMIT 20');
        await editPanel(ctx, deps, texts.adminBlockedText(lang, users), kb.blockedKeyboard(lang, users));
        return;
      }

      case 'broadcast': {
        setSession(deps.db, uid, 'broadcast');
        await safeAnswer(ctx);
        await sendPrompt(ctx, deps, t(lang, 'admin.broadcast.prompt'), lang);
        return;
      }

      case 'bconfirm': {
        const session = getSession(deps.db, uid);
        let draft = null;
        if (session && session.state === 'broadcast_confirm') {
          try {
            draft = JSON.parse(session.data || 'null');
          } catch {
            draft = null;
          }
        }
        const valid = draft ? validateBroadcastDraft(draft) : { ok: false };
        if (!session || session.state !== 'broadcast_confirm' || !draft || !valid.ok) {
          await safeAnswer(ctx, t(lang, 'admin.broadcast.no_pending'), { show_alert: true });
          return;
        }
        clearSession(deps.db, uid);
        const count = countBroadcastRecipients(deps.db);
        await safeAnswer(ctx);
        if (chatId && ctx.callbackQuery.message?.message_id) {
          await editMessageSafe(
            deps.bot,
            chatId,
            ctx.callbackQuery.message.message_id,
            t(lang, 'admin.broadcast.publishing', { count }),
            { reply_markup: { inline_keyboard: [] } },
          );
        }
        void runBroadcast(deps.bot, deps, uid, draft).catch(async (err) => {
          deps.logger.error('broadcast failed', { error: err.message });
          const adminLang = normalizeLanguage(getUserLanguage(deps.db, uid, deps.settings)) || defaultLanguage();
          await safeSend(deps.bot, uid, t(adminLang, 'admin.broadcast.failed_alert', { error: escapeHtml(err.message) }));
        });
        return;
      }

      case 'bcancel': {
        clearSession(deps.db, uid);
        await safeAnswer(ctx, t(lang, 'admin.broadcast.cancelled_alert'));
        if (chatId && ctx.callbackQuery.message?.message_id) {
          await editMessageSafe(
            deps.bot,
            chatId,
            ctx.callbackQuery.message.message_id,
            t(lang, 'admin.broadcast.cancelled_alert'),
            { reply_markup: { inline_keyboard: [] } },
          );
        }
        return;
      }

      default:
        await safeAnswer(ctx, t(lang, 'admin.action_unknown'));
    }
  };

  try {
    await handle();
  } catch (err) {
    deps.logger.error('admin callback failed', { data, error: err?.stack || err?.message || String(err) });
    await safeAnswer(ctx, t(lang, 'admin.session.execute_failed', { error: truncate(describeTelegramError(err), 120) }), {
      show_alert: true,
    });
  }
}

export function registerAdminHandlers(bot, deps) {
  bot.command('admin', async (ctx) => {
    if (!isAdmin(ctx.from.id, deps)) return;
    const panel = await buildHomePanel(deps, ctx.lang);
    await safeSend(deps.bot, ctx.chat.id, panel.text, { reply_markup: panel.keyboard });
  });

  bot.command('cancel', async (ctx) => {
    if (!isAdmin(ctx.from.id, deps)) return;
    const session = deps.db.get('SELECT state FROM admin_sessions WHERE admin_id = ?', ctx.from.id);
    if (!session) {
      await safeSend(deps.bot, ctx.chat.id, t(ctx.lang, 'admin.session.none'));
      return;
    }
    clearSession(deps.db, ctx.from.id);
    await safeSend(deps.bot, ctx.chat.id, t(ctx.lang, 'admin.session.cancelled_cmd'));
  });

  bot.command('block', async (ctx) => {
    if (!isAdmin(ctx.from.id, deps)) return;
    const lang = ctx.lang;
    const match = String(ctx.match || '').trim().split(/\s+/);
    const targetId = Number(match[0]);
    if (!Number.isSafeInteger(targetId)) {
      await safeSend(deps.bot, ctx.chat.id, t(lang, 'admin.cmd.block_usage'));
      return;
    }
    const reason = match.slice(1).join(' ') || t(lang, 'admin.cmd.default_block_reason');
    setUserBlocked(deps.db, targetId, true, reason);
    deps.limiter.tempBlock(targetId, 24 * 3600_000);
    await safeSend(deps.bot, ctx.chat.id, t(lang, 'admin.cmd.blocked', { userId: targetId, reason: escapeHtml(reason) }));
  });

  bot.command('unblock', async (ctx) => {
    if (!isAdmin(ctx.from.id, deps)) return;
    const lang = ctx.lang;
    const targetId = Number(String(ctx.match || '').trim().split(/\s+/)[0]);
    if (!Number.isSafeInteger(targetId)) {
      await safeSend(deps.bot, ctx.chat.id, t(lang, 'admin.cmd.unblock_usage'));
      return;
    }
    setUserBlocked(deps.db, targetId, false);
    deps.limiter.unblock(targetId);
    await safeSend(deps.bot, ctx.chat.id, t(lang, 'admin.cmd.unblocked', { userId: targetId }));
  });

  bot.command('info', async (ctx) => {
    if (!isAdmin(ctx.from.id, deps)) return;
    const lang = ctx.lang;
    const targetId = Number(String(ctx.match || '').trim().split(/\s+/)[0]);
    if (!Number.isSafeInteger(targetId)) {
      await safeSend(deps.bot, ctx.chat.id, t(lang, 'admin.cmd.info_usage'));
      return;
    }
    const user = getUser(deps.db, targetId);
    if (!user) {
      await safeSend(deps.bot, ctx.chat.id, t(lang, 'admin.cmd.info_not_found'));
      return;
    }
    const quota = await getQuotaFor(targetId, deps);
    const jobs = deps.db.get(
      "SELECT COUNT(*) AS c, COALESCE(SUM(CASE WHEN status = 'done' THEN 1 ELSE 0 END), 0) AS done FROM jobs WHERE user_id = ?",
      targetId,
    );
    const text = texts.adminUserInfoText(lang, { user, quota, jobs, timezone: deps.settings.get('timezone') });
    await safeSend(deps.bot, ctx.chat.id, text);
  });
}
