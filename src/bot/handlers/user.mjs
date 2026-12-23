import { upsertUser, getUser } from '../../core/users.mjs';
import { getQuotaFor, isAdmin, safeReply } from '../helpers.mjs';
import * as texts from '../texts.mjs';
import * as kb from '../keyboards.mjs';
import { editMessageSafe } from '../../download/deliver.mjs';
import { t, normalizeLanguage, getLanguageMeta } from '../../i18n/index.mjs';

export async function buildUserStats(ctx, deps) {
  const userId = ctx.from.id;
  const lang = ctx.lang;
  const quota = await getQuotaFor(userId, deps, { force: true });
  const timezone = deps.settings.get('timezone');
  let user = getUser(deps.db, userId);
  if (!user) {
    user = upsertUser(deps.db, ctx.from, timezone, Date.now(), {
      defaultLanguage: deps.settings.get('defaultLanguage'),
      autoDetect: deps.settings.get('autoDetectLanguage'),
    });
  }
  return { quota, user, timezone, lang, text: texts.userStatsText(lang, { user, quota, timezone }) };
}

export async function showUserMenu(ctx, deps, { edit = false } = {}) {
  const { text, lang } = await buildUserStats(ctx, deps);
  const admin = isAdmin(ctx.from.id, deps);
  const keyboard = kb.mainMenuKeyboard(lang, {
    isAdmin: admin,
    requiredChats: admin ? [] : deps.subscriptions.listChats(),
  });
  if (edit && ctx.callbackQuery?.message) {
    await editMessageSafe(deps.bot, ctx.callbackQuery.message.chat.id, ctx.callbackQuery.message.message_id, text, {
      reply_markup: keyboard,
    });
  } else {
    await safeReply(ctx, text, { reply_markup: keyboard });
  }
}

export async function showStartPanel(ctx, deps, { edit = false } = {}) {
  const lang = ctx.lang;
  const quota = await getQuotaFor(ctx.from.id, deps, { force: true });
  const settings = deps.settings.all();
  const admin = isAdmin(ctx.from.id, deps);
  const requiredChats = admin ? [] : deps.subscriptions.listChats();
  const botStats = deps.stats?.publicTotals?.() || null;
  const text = texts.startText(lang, {
    firstName: ctx.from.first_name || '',
    quota,
    requiredChats,
    cacheTtlHours: settings.cacheTtlHours,
    botStats,
  });
  const keyboard = kb.mainMenuKeyboard(lang, {
    isAdmin: admin,
    requiredChats,
  });
  if (edit && ctx.callbackQuery?.message) {
    await editMessageSafe(deps.bot, ctx.callbackQuery.message.chat.id, ctx.callbackQuery.message.message_id, text, {
      reply_markup: keyboard,
    });
  } else {
    await safeReply(ctx, text, { reply_markup: keyboard });
  }
}

export async function showLanguageMenu(ctx, deps, { edit = false } = {}) {
  const lang = ctx.lang;
  const text = texts.languageMenuText(lang);
  const keyboard = kb.languageKeyboard(lang);
  if (edit && ctx.callbackQuery?.message) {
    await editMessageSafe(deps.bot, ctx.callbackQuery.message.chat.id, ctx.callbackQuery.message.message_id, text, {
      reply_markup: keyboard,
    });
  } else {
    await safeReply(ctx, text, { reply_markup: keyboard });
  }
}

export function registerUserHandlers(bot, deps) {
  bot.command('start', async (ctx) => {
    await showStartPanel(ctx, deps);
  });

  // Single-menu philosophy: /help is kept only as a silent alias of /start
  // (it is not advertised in the command list or keyboards).
  bot.command('help', async (ctx) => {
    await showStartPanel(ctx, deps);
  });

  bot.command('stats', async (ctx) => {
    await showUserMenu(ctx, deps, { edit: false });
  });

  bot.command('language', async (ctx) => {
    await showLanguageMenu(ctx, deps, { edit: false });
  });
}

/** Handles callback langmenu / lang:<code>; returns true when handled. */
export async function handleLanguageCallback(ctx, deps, data) {
  const uid = ctx.from.id;
  if (data === 'langmenu') {
    await showLanguageMenu(ctx, deps, { edit: true });
    return true;
  }
  const match = data.match(/^lang:([a-z]{2,8})$/);
  if (!match) return false;
  const code = normalizeLanguage(match[1]);
  if (!code) return false;
  const now = Date.now();
  deps.db.run('UPDATE users SET language = ?, updated_at = ? WHERE id = ?', code, now, uid);
  if (ctx.userRow) ctx.userRow.language = code;
  ctx.lang = code;
  const meta = getLanguageMeta(code);
  const text = `${t(code, 'language.changed')}\n${texts.languageMenuText(code)}`;
  const chatId = ctx.callbackQuery.message?.chat?.id;
  const messageId = ctx.callbackQuery.message?.message_id;
  if (chatId && messageId) {
    await editMessageSafe(deps.bot, chatId, messageId, text, {
      reply_markup: kb.languageKeyboard(code),
    });
  }
  void meta;
  return true;
}
