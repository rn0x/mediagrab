import fsp from 'node:fs/promises';
import path from 'node:path';
import { getSession, setSession, clearSession } from '../../core/sessions.mjs';
import { SETTING_SCHEMA } from '../../core/settings.mjs';
import { safeSend } from '../helpers.mjs';
import * as texts from '../texts.mjs';
import * as kb from '../keyboards.mjs';
import { escapeHtml } from '../../util/format.mjs';
import { t, normalizeLanguage, defaultLanguage } from '../../i18n/index.mjs';
import { downloadTelegramFile } from '../telegram-file.mjs';
import { countBroadcastRecipients, getUserLanguage } from '../../core/users.mjs';
import {
  extractBroadcastContent,
  buildBroadcastDraft,
  validateBroadcastDraft,
  sendBroadcastContent,
} from '../../core/broadcast.mjs';

const MAX_COOKIE_BYTES = 2 * 1024 * 1024;
const ALBUM_DEBOUNCE_MS = 1300;

function adminLang(deps, uid) {
  return normalizeLanguage(getUserLanguage(deps.db, uid, deps.settings)) || defaultLanguage();
}

function validateCookieFile(text) {
  const lines = text.split(/\r?\n/);
  let valid = 0;
  for (const raw of lines) {
    const line = raw.trimEnd();
    if (!line.trim()) continue;
    if (line.startsWith('#') && !line.startsWith('#HttpOnly_')) continue;
    const body = line.startsWith('#HttpOnly_') ? line.slice('#HttpOnly_'.length) : line;
    const cols = body.split('\t');
    if (cols.length >= 7 && cols[0] && cols[5]) valid += 1;
  }
  return valid;
}

/** Sends a preview of the draft to the admin and asks for confirmation. */
async function sendBroadcastPreview(deps, adminId, chatId, draft, lang) {
  const count = countBroadcastRecipients(deps.db);
  try {
    await safeSend(deps.bot, chatId, t(lang, 'admin.broadcast.preview_header', { count }));
    await sendBroadcastContent(deps.bot.api, chatId, draft, { silent: true });
  } catch (err) {
    deps.logger.warn('broadcast preview failed', { error: err.message });
    setSession(deps.db, adminId, 'broadcast');
    await safeSend(deps.bot, chatId, t(lang, 'admin.broadcast.preview_failed', { error: escapeHtml(err.message) }));
    return;
  }
  setSession(deps.db, adminId, 'broadcast_confirm', draft);
  await safeSend(deps.bot, chatId, t(lang, 'admin.broadcast.confirm_prompt', { count }), {
    reply_markup: kb.broadcastConfirmKeyboard(lang),
  });
}

/** Finalizes an album collected across multiple updates and sends its preview. */
async function finalizeCollectedBroadcast(deps, adminId, chatId) {
  const session = getSession(deps.db, adminId);
  if (!session || session.state !== 'broadcast_collect') return;
  let data = {};
  try {
    data = JSON.parse(session.data || '{}');
  } catch {
    data = {};
  }
  const lang = adminLang(deps, adminId);
  const items = Array.isArray(data.items)
    ? data.items.filter((it) => it && it.file_id && ['photo', 'video'].includes(it.type))
    : [];
  if (items.length === 0) {
    setSession(deps.db, adminId, 'broadcast');
    await safeSend(deps.bot, chatId, t(lang, 'admin.broadcast.unsupported'));
    return;
  }
  const draft = buildBroadcastDraft({
    type: items[0].type,
    items,
    text: data.text || '',
    entities: data.entities || [],
  });
  const valid = validateBroadcastDraft(draft);
  if (!valid.ok) {
    setSession(deps.db, adminId, 'broadcast');
    await safeSend(deps.bot, chatId, t(lang, valid.errorKey));
    return;
  }
  clearSession(deps.db, adminId);
  await sendBroadcastPreview(deps, adminId, chatId, draft, lang);
}

async function handleAdminInput(ctx, deps, session, helpers) {
  const uid = ctx.from.id;
  const lang = ctx.lang;
  const msg = ctx.message;
  const chatId = msg.chat.id;
  const state = session.state || '';

  if (state.startsWith('set:')) {
    const key = state.slice(4);
    if (!SETTING_SCHEMA[key]) {
      clearSession(deps.db, uid);
      await safeSend(deps.bot, chatId, t(lang, 'admin.session.unknown_setting'));
      return;
    }
    if (typeof msg.text !== 'string') {
      await safeSend(deps.bot, chatId, t(lang, 'admin.session.value_as_text'));
      return;
    }
    const res = deps.settings.set(key, msg.text, lang);
    if (!res.ok) {
      await safeSend(deps.bot, chatId, `${escapeHtml(res.error)}\n${t(lang, 'admin.session.retry_or_cancel')}`);
      return;
    }
    clearSession(deps.db, uid);
    await safeSend(deps.bot, chatId, texts.settingSavedText(lang, key, res.value));
    return;
  }

  if (state === 'chat_add') {
    const raw = (msg.text || '').trim();
    if (!raw) {
      await safeSend(deps.bot, chatId, t(lang, 'admin.chats.add_usage'));
      return;
    }
    const ref = /^-?\d+$/.test(raw) ? Number(raw) : raw.startsWith('@') ? raw : `@${raw}`;
    let chat;
    try {
      chat = await ctx.api.getChat(ref);
    } catch (err) {
      await safeSend(deps.bot, chatId, t(lang, 'admin.chats.add_fetch_failed', { error: escapeHtml(err.description || err.message) }));
      return;
    }
    try {
      const me = await ctx.api.getChatMember(chat.id, deps.bot.botInfo.id);
      if (!['administrator', 'creator'].includes(me.status)) {
        await safeSend(
          deps.bot,
          chatId,
          t(lang, 'admin.chats.add_not_admin', {
            title: escapeHtml(chat.title || String(chat.id)),
            status: escapeHtml(me.status),
          }),
        );
        return;
      }
    } catch (err) {
      await safeSend(deps.bot, chatId, t(lang, 'admin.chats.add_check_failed', { error: escapeHtml(err.description || err.message) }));
      return;
    }
    let inviteLink = chat.username ? `https://t.me/${chat.username}` : null;
    if (!inviteLink) {
      try {
        const invite = await ctx.api.createChatInviteLink(chat.id, { name: 'bot-force-join' });
        inviteLink = invite.invite_link;
      } catch (err) {
        await safeSend(deps.bot, chatId, t(lang, 'admin.chats.add_no_invite', { error: escapeHtml(err.description || err.message) }));
        return;
      }
    }
    deps.db.run(
      `INSERT INTO required_chats (chat_id, title, username, invite_link, added_at) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(chat_id) DO UPDATE SET title = excluded.title, username = excluded.username, invite_link = excluded.invite_link`,
      chat.id,
      chat.title || null,
      chat.username || null,
      inviteLink,
      Date.now(),
    );
    deps.subscriptions.invalidate();
    clearSession(deps.db, uid);
    await safeSend(
      deps.bot,
      chatId,
      t(lang, 'admin.chats.added', {
        title: escapeHtml(chat.title || String(chat.id)),
        chatId: chat.id,
        link: escapeHtml(inviteLink),
      }),
    );
    return;
  }

  if (state.startsWith('cookie:')) {
    const platform = state.split(':')[1];
    if (!texts.COOKIE_PLATFORMS.includes(platform)) {
      clearSession(deps.db, uid);
      await safeSend(deps.bot, chatId, t(lang, 'admin.cookies.unknown_platform'));
      return;
    }
    if (!msg.document) {
      await safeSend(deps.bot, chatId, t(lang, 'admin.cookies.send_doc'));
      return;
    }
    if ((msg.document.file_size || 0) > MAX_COOKIE_BYTES) {
      await safeSend(deps.bot, chatId, t(lang, 'admin.cookies.too_large'));
      return;
    }
    await ctx.replyWithChatAction('typing').catch(() => {});
    const file = await ctx.api.getFile(msg.document.file_id);
    let buf;
    try {
      buf = await downloadTelegramFile({
        fileId: msg.document.file_id,
        filePath: file.file_path,
        config: deps.config,
        maxBytes: MAX_COOKIE_BYTES,
      });
    } catch (err) {
      if (err.code === 'TOO_LARGE') {
        await safeSend(deps.bot, chatId, t(lang, 'admin.cookies.too_large'));
        return;
      }
      deps.logger.warn('cookie file download failed', {
        error: err.message,
        localBotApi: Boolean(deps.config.telegramApiRoot),
        hasPath: Boolean(file.file_path),
      });
      await safeSend(deps.bot, chatId, t(lang, 'admin.cookies.fetch_unavailable'));
      return;
    }
    if (buf.length > MAX_COOKIE_BYTES) {
      await safeSend(deps.bot, chatId, t(lang, 'admin.cookies.too_large'));
      return;
    }
    const text = buf.toString('utf8');
    const valid = validateCookieFile(text);
    if (valid === 0) {
      await safeSend(deps.bot, chatId, t(lang, 'admin.cookies.invalid'));
      return;
    }
    await fsp.mkdir(deps.config.cookiesDir, { recursive: true });
    const dest = path.join(deps.config.cookiesDir, `${platform}.txt`);
    await fsp.writeFile(dest, buf, { mode: 0o600 });
    try {
      await fsp.chmod(dest, 0o600);
    } catch {
      /* windows */
    }
    clearSession(deps.db, uid);
    await safeSend(
      deps.bot,
      chatId,
      t(lang, 'admin.cookies.saved', { name: escapeHtml(t(lang, `platforms.${platform}`)), count: valid }),
      { reply_markup: kb.backKeyboard(lang, 'ad:cookies') },
    );
    return;
  }

  if (state === 'broadcast') {
    const content = extractBroadcastContent(msg);
    if (content.type === 'unsupported') {
      await safeSend(deps.bot, chatId, t(lang, 'admin.broadcast.unsupported'));
      return;
    }
    const isAlbumPart = Boolean(msg.media_group_id) && (content.type === 'photo' || content.type === 'video');
    if (isAlbumPart) {
      setSession(deps.db, uid, 'broadcast_collect', {
        media_group_id: msg.media_group_id,
        items: [content.item],
        text: content.text || '',
        entities: content.entities || [],
      });
      helpers.scheduleFinalize(uid, chatId);
      return;
    }
    const draft = buildBroadcastDraft({
      type: content.type,
      items: content.item ? [content.item] : [],
      text: content.text || '',
      entities: content.entities || [],
    });
    const valid = validateBroadcastDraft(draft);
    if (!valid.ok) {
      await safeSend(deps.bot, chatId, t(lang, valid.errorKey));
      return;
    }
    clearSession(deps.db, uid);
    await sendBroadcastPreview(deps, uid, chatId, draft, lang);
    return;
  }

  if (state === 'broadcast_collect') {
    let data = {};
    try {
      data = JSON.parse(session.data || '{}');
    } catch {
      data = {};
    }
    const content = extractBroadcastContent(msg);
    const sameAlbum =
      Boolean(msg.media_group_id) &&
      msg.media_group_id === data.media_group_id &&
      content.item &&
      (content.type === 'photo' || content.type === 'video');
    if (sameAlbum) {
      const items = Array.isArray(data.items) ? [...data.items] : [];
      if (items.length < 10) items.push(content.item);
      const text = content.text ? content.text : data.text || '';
      const entities = content.text ? content.entities || [] : data.entities || [];
      setSession(deps.db, uid, 'broadcast_collect', {
        media_group_id: data.media_group_id,
        items,
        text,
        entities,
      });
      helpers.scheduleFinalize(uid, chatId);
      return;
    }
    helpers.cancelTimer(uid);
    await finalizeCollectedBroadcast(deps, uid, chatId);
    await safeSend(deps.bot, chatId, t(lang, 'admin.broadcast.confirm_hint'));
    return;
  }

  if (state === 'broadcast_confirm') {
    await safeSend(deps.bot, chatId, t(lang, 'admin.broadcast.confirm_hint'));
    return;
  }

  clearSession(deps.db, uid);
  await safeSend(deps.bot, chatId, t(lang, 'admin.session.cleared'));
}

export function createAdminSessionMiddleware(deps) {
  const collectTimers = new Map();
  const cancelTimer = (uid) => {
    const timer = collectTimers.get(uid);
    if (timer) {
      clearTimeout(timer);
      collectTimers.delete(uid);
    }
  };
  const scheduleFinalize = (uid, chatId) => {
    cancelTimer(uid);
    const timer = setTimeout(() => {
      collectTimers.delete(uid);
      finalizeCollectedBroadcast(deps, uid, chatId).catch((err) => {
        deps.logger.warn('broadcast finalize failed', { error: err.message });
      });
    }, ALBUM_DEBOUNCE_MS);
    timer.unref?.();
    collectTimers.set(uid, timer);
  };

  return async function adminSessionMiddleware(ctx, next) {
    const msg = ctx.message;
    const uid = ctx.from?.id;
    if (!msg || !uid || !deps.config.adminIds.includes(uid)) return next();
    if (typeof msg.text === 'string' && msg.text.startsWith('/')) return next();
    const session = getSession(deps.db, uid);
    if (!session) return next();
    try {
      await handleAdminInput(ctx, deps, session, { scheduleFinalize, cancelTimer });
    } catch (err) {
      deps.logger.warn('admin input handling failed', { error: err.message });
      cancelTimer(uid);
      clearSession(deps.db, uid);
      await safeSend(deps.bot, msg.chat.id, t(ctx.lang, 'admin.session.input_failed', { error: escapeHtml(err.message) }));
    }
  };
}
