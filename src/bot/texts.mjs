import {
  SETTING_SCHEMA,
  SETTING_KEYS,
  describeSettingValue,
  settingLabel,
  settingHint,
} from '../core/settings.mjs';
import { t, getLanguageMeta, defaultLanguage } from '../i18n/index.mjs';
import { escapeHtml, formatBytes, formatDateTime, formatNumber, formatUptime, truncate } from '../util/format.mjs';

export const COOKIE_PLATFORMS = ['youtube', 'tiktok', 'instagram', 'facebook', 'pinterest', 'snapchat', 'twitter'];

export function platformName(lang, platform) {
  return t(lang, `platforms.${platform}`);
}

export function quotaLine(lang, quota) {
  return t(lang, 'quota.line', { used: quota.used, limit: quota.limit, remaining: quota.remaining });
}

export function modeLabel(lang, mode) {
  return t(lang, mode === 'audio' ? 'mode.audio' : 'mode.video');
}

export function languageMenuText(lang) {
  const current = getLanguageMeta(lang) || getLanguageMeta(defaultLanguage());
  const currentLabel = current ? `${current.flag} ${current.nativeName}` : String(lang);
  return t(lang, 'language.menu_title', { current: currentLabel });
}

export function startText(lang, { firstName = '', quota, hasRequiredChats = false, cacheTtlHours = 24 }) {
  return [
    t(lang, 'start.welcome', { name: escapeHtml(firstName || '') }),
    '',
    t(lang, 'start.intro'),
    t(lang, 'start.platforms1'),
    t(lang, 'start.platforms2'),
    '',
    t(lang, 'start.how_title'),
    t(lang, 'start.step1'),
    t(lang, 'start.step2'),
    t(lang, 'start.step3'),
    '',
    quotaLine(lang, quota),
    hasRequiredChats ? t(lang, 'start.join_hint') : '',
    t(lang, 'start.cache_hint', { hours: cacheTtlHours }),
  ]
    .filter(Boolean)
    .join('\n');
}

export function helpText(lang, { settings, requiredChats = [], quota }) {
  const lines = [
    t(lang, 'help.title'),
    '',
    t(lang, 'help.usage_title'),
    t(lang, 'help.usage'),
    t(lang, 'help.album_title'),
    t(lang, 'help.album'),
    t(lang, 'help.audio_title'),
    t(lang, 'help.audio'),
    t(lang, 'help.cache_title'),
    t(lang, 'help.cache', { hours: settings.cacheTtlHours }),
    t(lang, 'help.quality_title'),
    t(lang, 'help.quality', { height: settings.maxVideoHeight }),
    '',
    t(lang, 'help.platforms_title'),
    t(lang, 'help.platforms_list'),
    '',
    t(lang, 'help.quotas_title'),
    t(lang, 'help.quota_free', { free: settings.freeDailyQuota }),
    t(lang, 'help.quota_sub', { sub: settings.subscribedDailyQuota }),
  ];
  if (requiredChats.length > 0) {
    lines.push('', t(lang, 'help.required_title'));
    for (const chat of requiredChats) lines.push(`• ${escapeHtml(chat.title || chat.username || String(chat.chat_id))}`);
  } else {
    lines.push('', t(lang, 'help.no_required'));
  }
  if (quota) lines.push('', quotaLine(lang, quota));
  lines.push(
    '',
    t(lang, 'help.notes_title'),
    t(lang, 'help.note_private'),
    t(lang, 'help.note_refund'),
    t(lang, 'help.note_private_chat'),
    '',
    t(lang, 'help.commands'),
  );
  return lines.join('\n');
}

export function linkCardText(lang, { platformName: pName, platformEmoji, url, quota }) {
  const noQuotaLine =
    quota.remaining > 0
      ? quotaLine(lang, quota)
      : quota.membership?.chats?.length > 0 && !quota.subscribed
        ? t(lang, 'link.exhausted_hint')
        : t(lang, 'quota.exhausted_short', { used: quota.used, limit: quota.limit });
  return [
    t(lang, 'link.recognized_title'),
    t(lang, 'link.platform_line', { emoji: platformEmoji, platform: escapeHtml(pName) }),
    `🔗 ${escapeHtml(truncate(url, 140))}`,
    '',
    noQuotaLine,
    '',
    quota.remaining > 0 ? t(lang, 'link.choose') : t(lang, 'link.exhausted_hint'),
  ].join('\n');
}

export function exhaustedPlainText(lang, { quota }) {
  return [
    t(lang, 'quota.free_exhausted_title', { used: quota.used, limit: quota.limit }),
    '',
    t(lang, 'quota.free_exhausted_plain'),
  ].join('\n');
}

export function joinPromptText(lang, { quota }) {
  const chats = quota.membership?.chats || [];
  return [
    t(lang, 'quota.join_prompt_title', { used: quota.used, limit: quota.limit }),
    '',
    t(lang, 'quota.join_prompt_upgrade', { sub: quota.settings.subscribedDailyQuota }),
    ...chats.map((c, i) => `${i + 1}. ${escapeHtml(c.title || c.username || String(c.chat_id))}`),
    '',
    t(lang, 'quota.join_prompt_footer'),
  ].join('\n');
}

export function userStatsText(lang, { user, quota, timezone }) {
  const usernamePart = user.username ? t(lang, 'stats.username_part', { username: escapeHtml(user.username) }) : '';
  let statusKey = 'stats.status_free';
  if (quota.subscribed) statusKey = 'stats.status_subscribed';
  else if (quota.membership?.chats?.length > 0) statusKey = 'stats.status_not_subscribed';
  return [
    t(lang, 'stats.title'),
    t(lang, 'stats.id_line', { id: user.id, username: usernamePart }),
    t(lang, 'stats.joined_line', { date: formatDateTime(user.created_at, timezone) }),
    '',
    t(lang, 'stats.requests_line', {
      requests: formatNumber(user.requests_count),
      downloads: formatNumber(user.downloads_count),
      failed: formatNumber(user.failed_count),
    }),
    t(lang, 'stats.media_line', {
      videos: formatNumber(user.videos_count),
      photos: formatNumber(user.photos_count),
      audios: formatNumber(user.audios_count),
    }),
    t(lang, 'stats.total_line', { items: formatNumber(user.items_count), bytes: formatBytes(user.bytes_total) }),
    t(lang, 'stats.status_line', { status: t(lang, statusKey) }),
    '',
    quotaLine(lang, quota),
  ].join('\n');
}

// ---------------- Admin texts ----------------

function yesNo(lang, value) {
  return t(lang, value ? 'common.yes' : 'common.no');
}

export function adminHomeText(lang, { queueCounts, memory, uptimeSeconds, settings, cacheStats }) {
  return [
    t(lang, 'admin.home.title'),
    t(lang, 'admin.home.memory', { rss: memory.rss, heap: memory.heapUsed, uptime: formatUptime(uptimeSeconds) }),
    t(lang, 'admin.home.queue', {
      queued: queueCounts.queued,
      processing: queueCounts.processing,
      waiting: queueCounts.waiting,
    }),
    t(lang, 'admin.home.cache', { count: formatNumber(cacheStats.count), size: formatBytes(cacheStats.bytes) }),
    t(lang, 'admin.home.quota', { free: settings.freeDailyQuota, subscribed: settings.subscribedDailyQuota }),
    t(lang, 'admin.home.status', {
      maintenance: t(lang, settings.maintenanceMode ? 'admin.home.maint_on' : 'admin.home.maint_off'),
      autoUpdate: t(lang, settings.autoUpdateTools ? 'admin.home.auto_on' : 'admin.home.auto_off'),
    }),
  ].join('\n');
}

export function adminStatsText(lang, { agg, queueCounts, cacheStats, status, memory, uptimeSeconds }) {
  const totals = agg.totals || {};
  const today = agg.today || {};
  const versions = status?.versions || {};
  const lines = [
    t(lang, 'admin.stats.title'),
    t(lang, 'admin.stats.users', {
      users: formatNumber(totals.users),
      blocked: formatNumber(totals.blocked),
      new: formatNumber(today.new_users),
    }),
    t(lang, 'admin.stats.requests', {
      requests: formatNumber(totals.requests),
      downloads: formatNumber(totals.downloads),
      failed: formatNumber(totals.failed),
    }),
    t(lang, 'admin.stats.today', {
      done: formatNumber(today.jobs_done),
      failed: formatNumber(today.jobs_failed),
      hits: formatNumber(today.cache_hits),
      bytes: formatBytes(today.bytes),
    }),
    '',
    t(lang, 'admin.stats.media', {
      videos: formatNumber(totals.videos),
      photos: formatNumber(totals.photos),
      audios: formatNumber(totals.audios),
    }),
    t(lang, 'admin.stats.total', { items: formatNumber(totals.items), bytes: formatBytes(totals.bytes) }),
    '',
    t(lang, 'admin.stats.queue', {
      queued: queueCounts.queued,
      processing: queueCounts.processing,
      waiting: queueCounts.waiting,
    }),
    t(lang, 'admin.stats.cache', {
      count: formatNumber(cacheStats.count),
      bytes: formatBytes(cacheStats.bytes),
      disk: formatBytes(cacheStats.diskBytes),
      hits: formatNumber(cacheStats.hits),
    }),
    t(lang, 'admin.stats.runtime', { rss: memory.rss, heap: memory.heapUsed, uptime: formatUptime(uptimeSeconds) }),
    t(lang, 'admin.stats.tools', {
      ytdlp: escapeHtml(versions.ytDlp || '—'),
      gallerydl: escapeHtml(versions.galleryDl || '—'),
      ffmpeg: escapeHtml(versions.ffmpeg || '—'),
      deno: escapeHtml(versions.deno || '—'),
    }),
    t(lang, 'admin.stats.errors24', { count: formatNumber(agg.errors24h) }),
    '',
    t(lang, 'admin.stats.by_platform'),
  ];
  if (!agg.platforms || agg.platforms.length === 0) {
    lines.push(t(lang, 'admin.stats.no_data'));
  } else {
    for (const p of agg.platforms) {
      lines.push(
        t(lang, 'admin.stats.platform_line', {
          platform: escapeHtml(platformName(lang, p.platform)),
          done: formatNumber(p.jobs_done),
          failed: formatNumber(p.jobs_failed),
          videos: formatNumber(p.videos),
          photos: formatNumber(p.photos),
          audios: formatNumber(p.audios),
        }),
      );
    }
  }
  lines.push('', t(lang, 'admin.stats.top_users'));
  if (!agg.topUsers || agg.topUsers.length === 0) {
    lines.push(t(lang, 'admin.stats.no_users'));
  } else {
    agg.topUsers.slice(0, 5).forEach((u, i) => {
      const label = u.username
        ? `@${escapeHtml(u.username)}`
        : escapeHtml(u.first_name || t(lang, 'common.unnamed_user'));
      lines.push(
        t(lang, 'admin.stats.top_user_line', {
          rank: i + 1,
          name: label,
          id: u.id,
          items: formatNumber(u.items_count),
          downloads: formatNumber(u.downloads_count),
        }),
      );
    });
  }
  return lines.join('\n');
}

export function adminUsersText(lang, agg) {
  const lines = [t(lang, 'admin.users.title'), ''];
  if (!agg.topUsers || agg.topUsers.length === 0) {
    lines.push(t(lang, 'admin.stats.no_users'));
  } else {
    agg.topUsers.forEach((u, i) => {
      const label = u.username ? `@${escapeHtml(u.username)}` : escapeHtml(u.first_name || t(lang, 'common.unnamed_user'));
      lines.push(
        t(lang, 'admin.users.item', {
          rank: i + 1,
          name: label,
          id: u.id,
          downloads: formatNumber(u.downloads_count),
          failed: formatNumber(u.failed_count),
          videos: formatNumber(u.videos_count),
          photos: formatNumber(u.photos_count),
          audios: formatNumber(u.audios_count),
          items: formatNumber(u.items_count),
          bytes: formatBytes(u.bytes_total),
        }),
      );
    });
  }
  lines.push('', t(lang, 'admin.users.hint'));
  return lines.join('\n');
}

export function adminSettingsText(lang, { settings, page = 0, pageSize = 8 }) {
  const totalPages = Math.max(1, Math.ceil(SETTING_KEYS.length / pageSize));
  const safePage = Math.min(Math.max(0, page), totalPages - 1);
  const slice = SETTING_KEYS.slice(safePage * pageSize, safePage * pageSize + pageSize);
  const lines = [t(lang, 'admin.settings.title'), t(lang, 'admin.settings.page', { page: safePage + 1, total: totalPages }), ''];
  for (const key of slice) {
    lines.push(
      t(lang, 'admin.settings.item', {
        label: escapeHtml(settingLabel(lang, key)),
        value: escapeHtml(describeSettingValue(key, settings[key], lang)),
        hint: escapeHtml(settingHint(lang, key)),
      }),
    );
  }
  return lines.join('\n');
}

export function settingPromptText(lang, key, currentValue) {
  const meta = SETTING_SCHEMA[key];
  if (!meta) return t(lang, 'settings.errors.unknown');
  const hint = settingHint(lang, key);
  let typeHint = '';
  if (meta.type === 'int') typeHint = t(lang, 'admin.setting_prompt.type_int', { min: meta.min, max: meta.max });
  else if (meta.type === 'bool') typeHint = t(lang, 'admin.setting_prompt.type_bool');
  else if (meta.type === 'enum') typeHint = t(lang, 'admin.setting_prompt.type_enum', { values: meta.values.join(' / ') });
  else if (meta.type === 'timezone') typeHint = t(lang, 'admin.setting_prompt.type_timezone');
  else typeHint = t(lang, 'admin.setting_prompt.type_string', { min: meta.min, max: meta.max });
  return [
    t(lang, 'admin.setting_prompt.title', { label: escapeHtml(settingLabel(lang, key)) }),
    t(lang, 'admin.setting_prompt.current', { value: escapeHtml(describeSettingValue(key, currentValue, lang)) }),
    t(lang, 'admin.setting_prompt.hint', { hint: escapeHtml(hint) }),
    '',
    typeHint,
    '',
    t(lang, 'admin.setting_prompt.footer'),
  ].join('\n');
}

export function settingSavedText(lang, key, value) {
  return [
    t(lang, 'admin.setting_prompt.saved_title'),
    t(lang, 'admin.setting_prompt.saved_line', {
      label: escapeHtml(settingLabel(lang, key)),
      value: escapeHtml(describeSettingValue(key, value, lang)),
    }),
  ].join('\n');
}

export function adminChatsText(lang, chats, settings) {
  const lines = [
    t(lang, 'admin.chats.title'),
    t(lang, 'admin.chats.desc', { subscribed: settings.subscribedDailyQuota, free: settings.freeDailyQuota }),
    '',
  ];
  if (chats.length === 0) {
    lines.push(t(lang, 'admin.chats.empty'));
  } else {
    chats.forEach((chat, i) => {
      lines.push(
        t(lang, 'admin.chats.item_title', {
          index: i + 1,
          title: escapeHtml(chat.title || chat.username || String(chat.chat_id)),
        }),
      );
      lines.push(
        t(lang, 'admin.chats.item_id', {
          chatId: chat.chat_id,
          username: chat.username ? t(lang, 'admin.chats.item_username', { username: escapeHtml(chat.username) }) : '',
        }),
      );
      lines.push(t(lang, 'admin.chats.item_link', { link: chat.invite_link ? escapeHtml(chat.invite_link) : t(lang, 'admin.chats.no_link') }));
    });
  }
  lines.push('', t(lang, 'admin.chats.warning'));
  return lines.join('\n');
}

export function adminCookiesText(lang, statuses) {
  const lines = [t(lang, 'admin.cookies.title'), t(lang, 'admin.cookies.desc'), ''];
  for (const st of statuses) {
    if (st.exists) {
      lines.push(
        t(lang, 'admin.cookies.exists', {
          name: escapeHtml(st.name),
          size: formatBytes(st.size),
          date: formatDateTime(st.mtime, st.timezone),
        }),
      );
    } else {
      lines.push(t(lang, 'admin.cookies.missing', { name: escapeHtml(st.name) }));
    }
  }
  lines.push('', t(lang, 'admin.cookies.docs'));
  lines.push(t(lang, 'admin.cookies.security'));
  return lines.join('\n');
}

export function adminToolsText(lang, { status, settings, timezone }) {
  const versions = status.versions || {};
  const notAvailable = t(lang, 'admin.tools.missing');
  return [
    t(lang, 'admin.tools.title'),
    t(lang, 'admin.tools.ytdlp', { version: escapeHtml(versions.ytDlp || notAvailable) }),
    t(lang, 'admin.tools.gallerydl', { version: escapeHtml(versions.galleryDl || notAvailable) }),
    t(lang, 'admin.tools.ffmpeg', { version: escapeHtml(versions.ffmpeg || notAvailable), ffprobe: yesNo(lang, Boolean(versions.ffprobe)) }),
    t(lang, 'admin.tools.deno', { version: escapeHtml(versions.deno || notAvailable) }),
    t(lang, 'admin.tools.aria2', { status: t(lang, status.aria2c ? 'admin.tools.available' : 'admin.tools.missing') }),
    '',
    t(lang, 'admin.tools.mode', { mode: t(lang, status.mode === 'pip' ? 'admin.tools.mode_pip' : 'admin.tools.mode_release') }),
    t(lang, 'admin.tools.last_check', {
      date: status.state?.checkedAt ? formatDateTime(status.state.checkedAt, timezone) : t(lang, 'admin.tools.never'),
    }),
    t(lang, 'admin.tools.last_ffmpeg_check', {
      date: status.state?.ffmpegCheckedAt ? formatDateTime(status.state.ffmpegCheckedAt, timezone) : t(lang, 'admin.tools.never'),
    }),
    t(lang, 'admin.tools.auto_line', {
      enabled: t(lang, settings.autoUpdateTools ? 'settings.vals.enabled' : 'settings.vals.disabled'),
      channel: escapeHtml(settings.ytDlpChannel),
    }),
    '',
    t(lang, 'admin.tools.note'),
  ].join('\n');
}

export function toolsUpdateReportText(lang, result) {
  const lines = [t(lang, 'toolsupd.title'), ''];
  if (result.updated?.length) {
    for (const u of result.updated) {
      lines.push(
        t(lang, 'toolsupd.updated_item', {
          tool: escapeHtml(u.tool),
          from: escapeHtml(u.from || '—'),
          to: escapeHtml(u.to || '—'),
        }),
      );
    }
  } else {
    lines.push(t(lang, 'toolsupd.all_updated'));
  }
  if (result.errors?.length) {
    lines.push('', t(lang, 'toolsupd.errors_title'));
    for (const e of result.errors) {
      lines.push(t(lang, 'toolsupd.error_item', { tool: escapeHtml(e.tool), error: escapeHtml(truncate(e.error, 220)) }));
    }
  }
  if (result.notes?.length) {
    const noteKeys = { ffmpeg_baseline: 'tools.note.ffmpeg_baseline', pip_uptodate: 'tools.note.pip_uptodate' };
    lines.push('');
    for (const n of result.notes) {
      const key = noteKeys[n];
      lines.push(`ℹ️ ${escapeHtml(key ? t(lang, key) : n)}`);
    }
  }
  return lines.join('\n');
}

export function adminCacheText(lang, cacheStats) {
  return [
    t(lang, 'admin.cache.title'),
    t(lang, 'admin.cache.count', { count: formatNumber(cacheStats.count) }),
    t(lang, 'admin.cache.size', { bytes: formatBytes(cacheStats.bytes), disk: formatBytes(cacheStats.diskBytes) }),
    t(lang, 'admin.cache.hits', { hits: formatNumber(cacheStats.hits) }),
    '',
    t(lang, 'admin.cache.desc'),
    t(lang, 'admin.cache.clear_hint'),
  ].join('\n');
}

export function adminErrorsText(lang, errors, timezone) {
  const lines = [t(lang, 'admin.errors.title'), ''];
  if (!errors || errors.length === 0) {
    lines.push(t(lang, 'admin.errors.empty'));
  } else {
    for (const e of errors) {
      const extra =
        (e.job_id ? t(lang, 'admin.errors.job_part', { jobId: e.job_id }) : '') +
        (e.user_id ? t(lang, 'admin.errors.user_part', { userId: e.user_id }) : '');
      lines.push(
        t(lang, 'admin.errors.item', {
          date: formatDateTime(e.created_at, timezone),
          code: escapeHtml(e.code || 'UNKNOWN'),
          type: escapeHtml(e.type || '—'),
          platform: escapeHtml(e.platform || '—'),
          extra,
        }),
      );
      if (e.message) {
        lines.push(t(lang, 'admin.errors.message_line', { message: escapeHtml(truncate(e.message, 160)) }));
      }
    }
  }
  return lines.join('\n').slice(0, 3900);
}

export function adminBlockedText(lang, users) {
  const lines = [t(lang, 'admin.blocked.title'), ''];
  if (!users || users.length === 0) {
    lines.push(t(lang, 'admin.blocked.empty'));
  } else {
    for (const u of users) {
      const name = u.username ? `@${escapeHtml(u.username)}` : escapeHtml(u.first_name || t(lang, 'common.unnamed_user'));
      const reasonPart = u.block_reason ? t(lang, 'admin.blocked.reason_part', { reason: escapeHtml(u.block_reason) }) : '';
      lines.push(t(lang, 'admin.blocked.item', { name, id: u.id, reasonPart }));
    }
  }
  return lines.join('\n');
}

export function broadcastReportText(lang, { total, sent, failed, blocked }) {
  return [
    t(lang, 'admin.broadcast.report_title'),
    t(lang, 'admin.broadcast.report_total', { total: formatNumber(total) }),
    t(lang, 'admin.broadcast.report_sent', { sent: formatNumber(sent) }),
    t(lang, 'admin.broadcast.report_blocked', { blocked: formatNumber(blocked) }),
    t(lang, 'admin.broadcast.report_failed', { failed: formatNumber(failed) }),
  ].join('\n');
}

export function adminUserInfoText(lang, { user, quota, jobs, timezone }) {
  const usernamePart = user.username ? t(lang, 'stats.username_part', { username: escapeHtml(user.username) }) : '';
  const fullName = [user.first_name, user.last_name].filter(Boolean).join(' ') || t(lang, 'common.unnamed_user');
  const blockedReason = user.is_blocked && user.block_reason ? t(lang, 'admin.cmd.info_blocked_reason', { reason: escapeHtml(user.block_reason) }) : '';
  return [
    t(lang, 'admin.cmd.info_title'),
    t(lang, 'admin.cmd.info_identity', { id: user.id, username: usernamePart }),
    t(lang, 'admin.cmd.info_name', { name: escapeHtml(fullName) }),
    t(lang, 'admin.cmd.info_dates', {
      joined: formatDateTime(user.created_at, timezone),
      lastSeen: formatDateTime(user.last_seen_at, timezone),
    }),
    t(lang, 'admin.cmd.info_blocked', { status: yesNo(lang, !user.is_blocked), reason: blockedReason }),
    '',
    t(lang, 'admin.cmd.info_quota', {
      used: quota.used,
      limit: quota.limit,
      remaining: quota.remaining,
      subscribed: quota.subscribed ? t(lang, 'admin.cmd.info_subscribed') : '',
    }),
    t(lang, 'admin.cmd.info_activity', {
      requests: formatNumber(user.requests_count),
      downloads: formatNumber(user.downloads_count),
      failed: formatNumber(user.failed_count),
    }),
    t(lang, 'admin.cmd.info_media', {
      videos: formatNumber(user.videos_count),
      photos: formatNumber(user.photos_count),
      audios: formatNumber(user.audios_count),
      items: formatNumber(user.items_count),
      bytes: formatNumber(user.bytes_total),
    }),
    t(lang, 'admin.cmd.info_jobs', { count: formatNumber(jobs.c), done: formatNumber(jobs.done) }),
  ].join('\n');
}
