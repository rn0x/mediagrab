import { PLATFORMS, buildCacheKey } from '../../core/platforms.mjs';
import { getPendingRequest, requestSupportsMode } from '../../core/requests.mjs';
import { incrementUserRequests } from '../../core/users.mjs';
import { getQuotaFor, isAdmin, safeAnswer, safeSend } from '../helpers.mjs';
import * as texts from '../texts.mjs';
import * as kb from '../keyboards.mjs';
import { editMessageSafe, describeTelegramError } from '../../download/deliver.mjs';
import { escapeHtml, truncate } from '../../util/format.mjs';
import { handleAdminCallback } from './admin.mjs';
import { showUserMenu, showStartPanel, handleLanguageCallback } from './user.mjs';
import { t, defaultLanguage } from '../../i18n/index.mjs';

async function handleGo(ctx, deps, reqId, mode) {
  const uid = ctx.from.id;
  const lang = ctx.lang;
  const chatId = ctx.callbackQuery.message?.chat?.id;
  const messageId = ctx.callbackQuery.message?.message_id;
  if (!chatId || !messageId) {
    await safeAnswer(ctx, t(lang, 'common.action_failed'));
    return;
  }
  if (!['video', 'audio'].includes(mode)) {
    await safeAnswer(ctx, t(lang, 'quota.unknown_mode'), { show_alert: true });
    return;
  }
  const req = getPendingRequest(deps.db, reqId);
  if (!req || req.user_id !== uid) {
    await safeAnswer(ctx, t(lang, 'quota.request_expired'), { show_alert: true });
    return;
  }
  if (req.used_at) {
    await safeAnswer(ctx, t(lang, 'quota.request_used'), { show_alert: true });
    return;
  }
  if (req.expires_at <= Date.now()) {
    await safeAnswer(ctx, t(lang, 'quota.request_expired'), { show_alert: true });
    return;
  }
  if (mode === 'audio' && !requestSupportsMode(req, 'audio')) {
    await safeAnswer(ctx, t(lang, 'link.audio_not_available_alert'), { show_alert: true });
    return;
  }

  const s = deps.settings.all();
  const admin = isAdmin(uid, deps);
  if (s.maintenanceMode && !admin) {
    await safeAnswer(ctx, s.maintenanceMessage, { show_alert: true });
    return;
  }

  let quota;
  try {
    // Re-check required-channel membership at click time so leaving channels takes effect immediately.
    quota = await getQuotaFor(uid, deps, { force: true });
  } catch (err) {
    deps.logger.warn('quota check failed', { error: err.message });
    await safeAnswer(ctx, t(lang, 'quota.check_failed'), { show_alert: true });
    return;
  }

  if (!admin && quota.remaining <= 0) {
    await safeAnswer(ctx, t(lang, 'quota.exhausted_alert'), { show_alert: true });
    if (quota.membership.chats.length > 0 && !quota.subscribed) {
      await safeSend(deps.bot, chatId, texts.joinPromptText(lang, { quota }), {
        reply_markup: kb.joinKeyboard(lang, quota.membership.chats, reqId),
      });
    } else if (quota.limit === 0) {
      await safeSend(deps.bot, chatId, t(lang, 'quota.disabled'));
    } else {
      await safeSend(deps.bot, chatId, texts.exhaustedPlainText(lang, { quota }));
    }
    return;
  }

  const cacheKey = buildCacheKey(req.platform, req.normalized_url, mode, s);
  const hasFreshCache = Boolean(deps.cache.get(cacheKey));
  let result;
  try {
    result = deps.queue.enqueue({
      userId: uid,
      chatId,
      url: req.url,
      normalizedUrl: req.normalized_url,
      platform: req.platform,
      mode,
      cacheKey,
      statusMessageId: messageId,
      quotaDay: quota.day,
      quotaLimit: admin ? 0 : quota.limit,
      pendingRequestId: reqId,
      maxActivePerUser: Math.max(1, Number(s.maxActiveJobsPerUser) || 2),
      maxQueueSize: Math.max(10, Number(s.maxQueueSize) || 200),
      hasFreshCache,
      skipQuota: admin,
      skipUserLimit: admin,
    });
  } catch (err) {
    deps.logger.error('enqueue failed', { error: err.stack || err.message });
    await safeAnswer(ctx, t(lang, 'quota.enqueue_failed'), { show_alert: true });
    return;
  }

  if (!result.ok) {
    switch (result.reason) {
      case 'quota':
        await safeAnswer(ctx, t(lang, 'quota.exhausted_alert'), { show_alert: true });
        if (quota.membership.chats.length > 0 && !quota.subscribed) {
          await safeSend(deps.bot, chatId, texts.joinPromptText(lang, { quota }), {
            reply_markup: kb.joinKeyboard(lang, quota.membership.chats, reqId),
          });
        } else {
          await safeSend(deps.bot, chatId, texts.exhaustedPlainText(lang, { quota }));
        }
        break;
      case 'user_limit':
        await safeAnswer(ctx, t(lang, 'quota.user_limit', { active: result.active }), { show_alert: true });
        break;
      case 'queue_full':
        await safeAnswer(ctx, t(lang, 'quota.queue_full'), { show_alert: true });
        break;
      case 'pending_used':
      case 'pending_expired':
      case 'pending_missing':
        await safeAnswer(ctx, t(lang, 'quota.expired_alert'), { show_alert: true });
        break;
      default:
        await safeAnswer(ctx, t(lang, 'quota.enqueue_failed'), { show_alert: true });
    }
    return;
  }

  await safeAnswer(ctx);
  incrementUserRequests(deps.db, uid);
  const job = result.job;
  const platformKey = PLATFORMS[job.platform] ? job.platform : 'generic';
  const jobLine = t(lang, 'common.job_line', { jobId: job.id });
  const queuedText = result.duplicate
    ? `${t(lang, 'link.waiting_title')}\n${t(lang, 'link.waiting_body')}\n${jobLine}`
    : `${t(lang, 'link.queued_title')}\n${escapeHtml(t(lang, `platforms.${platformKey}`))} • ${texts.modeLabel(lang, mode)}\n${jobLine}`;
  await editMessageSafe(deps.bot, chatId, messageId, queuedText, { reply_markup: { inline_keyboard: [] } });
}

async function handleCancelRequest(ctx, deps, reqId) {
  const uid = ctx.from.id;
  const lang = ctx.lang;
  const req = getPendingRequest(deps.db, reqId);
  if (!req || req.user_id !== uid) {
    await safeAnswer(ctx, t(lang, 'quota.request_missing'));
    return;
  }
  deps.db.run('DELETE FROM pending_requests WHERE id = ? AND user_id = ?', reqId, uid);
  await safeAnswer(ctx, t(lang, 'quota.cancelled'));
  const chatId = ctx.callbackQuery.message?.chat?.id;
  const messageId = ctx.callbackQuery.message?.message_id;
  if (chatId && messageId) {
    await editMessageSafe(deps.bot, chatId, messageId, t(lang, 'quota.cancelled_text'), { reply_markup: { inline_keyboard: [] } });
  }
}

async function handleCheckMembership(ctx, deps, reqId) {
  const uid = ctx.from.id;
  const lang = ctx.lang;
  const chatId = ctx.callbackQuery.message?.chat?.id;
  const messageId = ctx.callbackQuery.message?.message_id;
  let quota;
  try {
    quota = await getQuotaFor(uid, deps, { force: true });
  } catch {
    await safeAnswer(ctx, t(lang, 'quota.not_joined_check_failed'), { show_alert: true });
    return;
  }
  if (quota.subscribed) {
    await safeAnswer(ctx, t(lang, 'quota.joined_ok_alert'));
    if (chatId && messageId) {
      await editMessageSafe(deps.bot, chatId, messageId, t(lang, 'quota.joined_ok_text'), {
        reply_markup: { inline_keyboard: [] },
      });
    }
    return;
  }
  const missingNames = (quota.membership.missing || []).map((c) => c.title || c.username || String(c.chat_id)).join('، ');
  const missing = missingNames ? t(lang, 'quota.not_joined_in', { missing: missingNames }) : '';
  await safeAnswer(ctx, t(lang, 'quota.not_joined_alert', { missing }), { show_alert: true });
  void reqId;
}

async function handleSubscriptionCheck(ctx, deps) {
  const uid = ctx.from.id;
  const lang = ctx.lang;
  let quota;
  try {
    quota = await getQuotaFor(uid, deps, { force: true });
  } catch {
    await safeAnswer(ctx, t(lang, 'quota.not_joined_check_failed'), { show_alert: true });
    return;
  }
  if (quota.subscribed) {
    await safeAnswer(ctx, t(lang, 'quota.joined_ok_alert'));
    await showUserMenu(ctx, deps, { edit: true });
    return;
  }
  const missingNames = (quota.membership.missing || []).map((c) => c.title || c.username || String(c.chat_id)).join('، ');
  const missing = missingNames ? t(lang, 'quota.not_joined_in', { missing: missingNames }) : '';
  await safeAnswer(ctx, t(lang, 'quota.not_joined_alert', { missing }), { show_alert: true });
}

export function registerCallbackHandler(bot, deps) {
  bot.on('callback_query:data', async (ctx) => {
    const data = ctx.callbackQuery.data || '';
    const uid = ctx.from.id;
    const lang = ctx.lang || defaultLanguage();
    try {
      if (data.startsWith('ad:')) {
        await handleAdminCallback(ctx, deps);
        return;
      }
      if (data === 'me') {
        await safeAnswer(ctx);
        await showUserMenu(ctx, deps, { edit: true });
        return;
      }
      if (data === 'help') {
        // Legacy button from older messages: show the single unified panel.
        await safeAnswer(ctx);
        await showStartPanel(ctx, deps, { edit: true });
        return;
      }
      if (data === 'subchk') {
        await handleSubscriptionCheck(ctx, deps);
        return;
      }
      if (data === 'langmenu' || data.startsWith('lang:')) {
        const handled = await handleLanguageCallback(ctx, deps, data);
        if (handled) {
          await safeAnswer(ctx, data === 'langmenu' ? '' : t(ctx.lang, 'language.changed'));
          return;
        }
      }
      const match = data.match(/^(go|no|chk):([A-Za-z0-9_-]+)(?::(video|audio))?$/);
      if (!match) {
        await safeAnswer(ctx, t(lang, 'common.unknown_button'));
        return;
      }
      const [, action, reqId, mode] = match;
      if (action === 'go') await handleGo(ctx, deps, reqId, mode);
      else if (action === 'no') await handleCancelRequest(ctx, deps, reqId);
      else if (action === 'chk') await handleCheckMembership(ctx, deps, reqId);
    } catch (err) {
      deps.logger.error('callback handler error', { data, error: err?.stack || err?.message || String(err) });
      try {
        await ctx.api.answerCallbackQuery(ctx.callbackQuery.id, { text: t(lang, 'common.unknown_error'), show_alert: true });
      } catch {
        await safeSend(deps.bot, ctx.callbackQuery.message?.chat?.id, t(lang, 'common.unknown_error'));
      }
      if (!err?.error_code) {
        const detail = truncate(err?.stack || err?.message || String(err), 500);
        await deps.notifier
          .sendThrottledLocalized(
            `cb:${err?.code || 'ERR'}:${String(err?.message || '').slice(0, 60)}`,
            (adminLang) =>
              `${t(adminLang, 'admin.notify.callback_error_title')}\n${t(adminLang, 'admin.notify.callback_error_body', {
                userId: uid,
                detail: escapeHtml(detail),
              })}`,
            5 * 60_000,
          )
          .catch(() => {});
      } else {
        deps.logger.warn('telegram callback error', { error: describeTelegramError(err) });
      }
    }
  });
}
