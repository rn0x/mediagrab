import { t, availableLanguages } from '../i18n/index.mjs';

export function btn(text, callbackData) {
  return { text, callback_data: callbackData };
}

export function urlBtn(text, url) {
  return { text, url };
}

function channelLink(chat) {
  if (chat.invite_link) return chat.invite_link;
  if (chat.username) return `https://t.me/${chat.username}`;
  return null;
}

function channelLabel(chat) {
  return String(chat.title || (chat.username ? `@${chat.username}` : chat.chat_id)).slice(0, 48);
}

export function mainMenuKeyboard(lang, { isAdmin = false, requiredChats = [] } = {}) {
  const rows = [[btn(t(lang, 'buttons.stats'), 'me'), btn(t(lang, 'buttons.language'), 'langmenu')]];
  const channelButtons = [];
  for (const chat of requiredChats) {
    const link = channelLink(chat);
    if (!link) continue;
    channelButtons.push(urlBtn(channelLabel(chat), link));
  }
  for (let i = 0; i < channelButtons.length; i += 2) rows.push(channelButtons.slice(i, i + 2));
  if (requiredChats.length > 0) rows.push([btn(t(lang, 'buttons.check_sub'), 'subchk')]);
  if (isAdmin) rows.push([btn(t(lang, 'buttons.admin_panel'), 'ad:home')]);
  return { inline_keyboard: rows };
}

export function languageKeyboard(lang) {
  const rows = [];
  let row = [];
  for (const meta of availableLanguages()) {
    const label = `${meta.nativeName}${meta.code === lang ? ' ✓' : ''}`;
    row.push(btn(label, `lang:${meta.code}`));
    if (row.length === 2) {
      rows.push(row);
      row = [];
    }
  }
  if (row.length) rows.push(row);
  rows.push([btn(t(lang, 'buttons.back'), 'me')]);
  return { inline_keyboard: rows };
}

export function linkCardKeyboard(lang, requestId, probe = null) {
  const kind = probe?.ok ? probe.kind : 'unknown';
  const hasAudio = probe?.hasAudio;
  const actions = [];
  if (kind === 'audio') {
    actions.push(btn(t(lang, 'buttons.download_audio'), `go:${requestId}:audio`));
  } else {
    let labelKey = 'buttons.video';
    let vars;
    if (kind === 'photo') {
      if (Number(probe?.photoCount) > 1) {
        labelKey = 'buttons.download_photos';
        vars = { count: probe.photoCount };
      } else {
        labelKey = 'buttons.download_photo';
      }
    } else if (kind === 'video') {
      if (Number(probe?.videoCount) > 1) {
        labelKey = 'buttons.download_videos';
        vars = { count: probe.videoCount };
      } else {
        labelKey = 'buttons.download_video';
      }
    } else if (kind === 'mixed') {
      labelKey = 'buttons.download_mixed';
      vars = { count: Math.max(1, Number(probe?.itemCount) || 1) };
    }
    actions.push(btn(t(lang, labelKey, vars), `go:${requestId}:video`));
    if (hasAudio !== false) actions.push(btn(t(lang, 'buttons.download_audio'), `go:${requestId}:audio`));
  }
  return {
    inline_keyboard: [actions, [btn(t(lang, 'buttons.cancel'), `no:${requestId}`)]],
  };
}

export function joinKeyboard(lang, chats, requestId = null) {
  const rows = [];
  for (const chat of chats) {
    const link = channelLink(chat);
    if (!link) continue;
    rows.push([urlBtn(channelLabel(chat), link)]);
  }
  if (requestId) rows.push([btn(t(lang, 'buttons.checked_sub'), `chk:${requestId}`)]);
  return { inline_keyboard: rows };
}

export function backKeyboard(lang, target = 'ad:home') {
  return { inline_keyboard: [[btn(t(lang, 'buttons.back'), target)]] };
}

export function adminHomeKeyboard(lang, { maintenance = false } = {}) {
  return {
    inline_keyboard: [
      [btn(t(lang, 'buttons.admin_stats'), 'ad:stats'), btn(t(lang, 'buttons.admin_users'), 'ad:users')],
      [btn(t(lang, 'buttons.admin_settings'), 'ad:settings:0'), btn(t(lang, 'buttons.admin_chats'), 'ad:chats')],
      [btn(t(lang, 'buttons.admin_cookies'), 'ad:cookies'), btn(t(lang, 'buttons.admin_tools'), 'ad:tools')],
      [btn(t(lang, 'buttons.admin_cache'), 'ad:cache'), btn(t(lang, 'buttons.admin_broadcast'), 'ad:broadcast')],
      [btn(t(lang, 'buttons.admin_blocked'), 'ad:blocked'), btn(t(lang, 'buttons.admin_errors'), 'ad:errors')],
      [btn(t(lang, maintenance ? 'buttons.admin_maint_on' : 'buttons.admin_maint_off'), 'ad:maint')],
    ],
  };
}

export function settingsKeyboard(lang, keys, { page = 0, pageSize = 8, describe }) {
  const totalPages = Math.max(1, Math.ceil(keys.length / pageSize));
  const safePage = Math.min(Math.max(0, page), totalPages - 1);
  const slice = keys.slice(safePage * pageSize, safePage * pageSize + pageSize);
  const rows = slice.map((key) => {
    const meta = describe(key);
    const label = `${meta.label}: ${meta.value}`;
    return [btn(label.length > 55 ? `${label.slice(0, 54)}…` : label, `ad:set:${key}`)];
  });
  const nav = [];
  if (safePage > 0) nav.push(btn(t(lang, 'buttons.prev'), `ad:settings:${safePage - 1}`));
  nav.push(btn(`${safePage + 1}/${totalPages}`, 'ad:noop'));
  if (safePage < totalPages - 1) nav.push(btn(t(lang, 'buttons.next'), `ad:settings:${safePage + 1}`));
  rows.push(nav);
  rows.push([btn(t(lang, 'buttons.back'), 'ad:home')]);
  return { inline_keyboard: rows };
}

export function chatsKeyboard(lang, chats) {
  const rows = chats.map((chat) => [
    btn(
      t(lang, 'buttons.admin_del_chat', { title: (chat.title || chat.username || String(chat.chat_id)).slice(0, 30) }),
      `ad:chats:del:${chat.id}`,
    ),
  ]);
  rows.push([btn(t(lang, 'buttons.admin_add_chat'), 'ad:chats:add')]);
  rows.push([btn(t(lang, 'buttons.back'), 'ad:home')]);
  return { inline_keyboard: rows };
}

export function cookiesKeyboard(lang, statuses) {
  const rows = [];
  let row = [];
  for (const st of statuses) {
    row.push(btn(`${st.name} ${st.exists ? '✓' : '+'}`, `ad:cookie:${st.platform}`));
    if (row.length === 2) {
      rows.push(row);
      row = [];
    }
  }
  if (row.length) rows.push(row);
  rows.push([btn(t(lang, 'buttons.back'), 'ad:home')]);
  return { inline_keyboard: rows };
}

export function cookieDetailKeyboard(lang, platform, exists) {
  const rows = [[btn(t(lang, 'buttons.cookie_upload'), `ad:cset:${platform}`)]];
  if (exists) rows.push([btn(t(lang, 'buttons.cookie_delete'), `ad:cdel:${platform}`)]);
  rows.push([btn(t(lang, 'buttons.back'), 'ad:cookies')]);
  return { inline_keyboard: rows };
}

export function toolsKeyboard(lang) {
  return {
    inline_keyboard: [
      [btn(t(lang, 'buttons.tools_update'), 'ad:tools:update')],
      [btn(t(lang, 'buttons.back'), 'ad:home')],
    ],
  };
}

export function cacheKeyboard(lang) {
  return {
    inline_keyboard: [
      [btn(t(lang, 'buttons.cache_clear'), 'ad:cache:clear')],
      [btn(t(lang, 'buttons.back'), 'ad:home')],
    ],
  };
}

export function blockedKeyboard(lang, users) {
  const rows = users.map((u) => [
    btn(
      t(lang, 'buttons.unblock', { name: (u.username ? `@${u.username}` : u.first_name || String(u.id)).slice(0, 30) }),
      `ad:unblock:${u.id}`,
    ),
  ]);
  rows.push([btn(t(lang, 'buttons.back'), 'ad:home')]);
  return { inline_keyboard: rows };
}

export function broadcastConfirmKeyboard(lang) {
  return {
    inline_keyboard: [
      [
        btn(t(lang, 'buttons.broadcast_confirm'), 'ad:bconfirm'),
        btn(t(lang, 'buttons.broadcast_cancel'), 'ad:bcancel'),
      ],
    ],
  };
}

export function sessionCancelKeyboard(lang) {
  return { inline_keyboard: [[btn(t(lang, 'buttons.cancel'), 'ad:sesscancel')]] };
}
