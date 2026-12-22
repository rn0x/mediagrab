import fsp from 'node:fs/promises';
import path from 'node:path';
import { InputFile, GrammyError } from 'grammy';
import { probeMedia, remuxToMp4 } from './ffmpeg.mjs';
import { fileSize } from '../util/fs.mjs';
import { escapeHtml, formatBytes, truncate } from '../util/format.mjs';
import { logger } from '../logger.mjs';
import { t, normalizeLanguage, defaultLanguage } from '../i18n/index.mjs';

const PHOTO_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp']);
const VIDEO_EXTS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'flv', 'ts', '3gp', 'mpg', 'mpeg']);
const AUDIO_EXTS = new Set(['mp3', 'm4a', 'ogg', 'oga', 'opus', 'wav', 'flac', 'aac', 'wma']);

export function describeTelegramError(err) {
  if (err instanceof GrammyError) return `Telegram ${err.error_code}: ${err.description}`;
  return err?.message || String(err);
}

export function isUserBlockedError(err) {
  if (!(err instanceof GrammyError)) return false;
  return err.error_code === 403 && /blocked|user is deactivated|bot can't initiate|chat not found|bot was kicked/i.test(err.description || '');
}

export function isInvalidFileIdError(err) {
  if (!(err instanceof GrammyError)) return false;
  return err.error_code === 400 && /wrong file identifier|file reference|file_id|invalid file/i.test(err.description || '');
}

export class CacheUnavailableError extends Error {
  constructor(message = 'cache unavailable') {
    super(message);
    this.name = 'CacheUnavailableError';
    this.code = 'CACHE_UNAVAILABLE';
  }
}

/** Retries transient Telegram failures (429 with retry_after, 5xx). */
export async function callTelegram(fn, { retries = 2 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (!(err instanceof GrammyError)) throw err;
      const isRate = err.error_code === 429;
      const isServer = err.error_code >= 500;
      if ((!isRate && !isServer) || attempt === retries) throw err;
      const waitSeconds = isRate ? Math.min(Number(err.parameters?.retry_after) || 1, 30) : Math.min(2 ** attempt, 8);
      await new Promise((resolve) => setTimeout(resolve, waitSeconds * 1000));
    }
  }
  throw lastErr;
}

export async function editMessageSafe(bot, chatId, messageId, text, extra = {}) {
  if (!chatId || !messageId) return false;
  try {
    await callTelegram(
      () =>
        bot.api.editMessageText(chatId, messageId, text, {
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true },
          ...extra,
        }),
      { retries: 1 },
    );
    return true;
  } catch (err) {
    const msg = describeTelegramError(err);
    if (!/message is not modified|message to edit not found|message can't be edited/i.test(msg)) {
      logger.debug('editMessageSafe ignored error', { message: msg });
    }
    return false;
  }
}

function pickString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim();
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    if (value && typeof value === 'object') {
      const inner = value.username || value.name || value.full_name || value.nickname || value.title || value.display_name;
      if (typeof inner === 'string' && inner.trim()) return inner.trim();
    }
  }
  return null;
}

/** Reads yt-dlp info JSON and gallery-dl metadata JSON sidecars. */export async function readMetadata(files) {
  const meta = { title: null, uploader: null, description: null, duration: null };
  const jsonFiles = (Array.isArray(files) ? files : [])
    .filter((f) => String(f).toLowerCase().endsWith('.json'))
    .slice(0, 8);
  for (const file of jsonFiles) {
    try {
      const st = await fsp.stat(file);
      if (!st.isFile() || st.size > 512 * 1024) continue;
      const data = JSON.parse(await fsp.readFile(file, 'utf8'));
      if (!data || typeof data !== 'object' || Array.isArray(data)) continue;
      meta.title ||= pickString(data.title, data.fulltitle, data.track, data.song);
      meta.uploader ||= pickString(
        data.uploader,
        data.channel,
        data.creator,
        data.uploader_id,
        data.uploader_name,
        data.user,
        data.username,
        data.owner,
        data.author,
        data.nickname,
        data.account,
        data.fullname,
      );
      meta.description ||= pickString(
        data.description,
        data.caption,
        data.desc,
        data.description_text,
        data.desc_text,
        data.full_text,
        data.content,
        data.text,
        data.post_text,
        data.note,
      );
      const dur = Number(data.duration ?? data.video_duration);
      if (!meta.duration && Number.isFinite(dur) && dur > 0) meta.duration = dur;
    } catch {
      /* ignore malformed metadata */
    }
  }
  return meta;
}

// Platforms whose caption/description field doubles as the post text; avoid duplicate title+description.
const CAPTION_PLATFORMS = new Set(['tiktok', 'instagram', 'pinterest', 'snapchat', 'twitter']);

/**
 * Normalizes post metadata for delivery:
 *  - caption-style platforms (TikTok/Instagram/...) fall back to the title when no description exists
 *  - if description equals title on those platforms, clear the title so only the description carries it
 */
export function normalizePostMeta(platform, meta) {
  const out = {
    title: meta?.title ?? null,
    uploader: meta?.uploader ?? null,
    description: meta?.description ?? null,
    duration: meta?.duration ?? null,
  };
  if (!out.description && CAPTION_PLATFORMS.has(platform) && out.title) out.description = out.title;
  if (
    CAPTION_PLATFORMS.has(platform) &&
    out.description &&
    out.title &&
    String(out.description).trim() === String(out.title).trim()
  ) {
    out.title = null;
  }
  return out;
}

export function classifyByExtension(file) {
  const ext = path.extname(file).toLowerCase().slice(1);
  if (PHOTO_EXTS.has(ext)) return { kind: 'photo', ext };
  if (VIDEO_EXTS.has(ext)) return { kind: 'video', ext };
  if (AUDIO_EXTS.has(ext)) return { kind: 'audio', ext };
  return { kind: 'document', ext };
}

function isVideoTelegramFriendly(info, ext) {
  if (!info) return false;
  const containerOk = ['mp4', 'm4v', 'mov'].includes(ext);
  const videoOk = info.videoCodec === 'h264';
  const audioOk = !info.audioCodec || ['aac', 'mp3'].includes(info.audioCodec);
  return containerOk && videoOk && audioOk;
}

/**
 * Converts downloaded files into delivery items. Videos are probed with ffprobe and,
 * when needed, losslessly remuxed to a Telegram-friendly mp4 (never re-encoded).
 */
export async function prepareMedia({ files, tools, signal }) {
  const items = [];
  for (const file of files) {
    const { kind, ext } = classifyByExtension(file);
    const st = await fsp.stat(file).catch(() => null);
    if (!st || !st.isFile() || st.size === 0) continue;

    const item = {
      localPath: file,
      localName: path.basename(file),
      kind,
      sendType: 'document',
      size: st.size,
    };

    if (kind === 'photo') {
      item.sendType = PHOTO_EXTS.has(ext) && st.size <= 10 * 1024 * 1024 ? 'photo' : 'document';
    } else if (kind === 'audio') {
      item.sendType = ['mp3', 'm4a', 'ogg', 'oga', 'opus'].includes(ext) ? 'audio' : 'document';
    } else if (kind === 'video') {
      const info = await probeMedia({ file, tools, signal });
      if (info) {
        item.duration = info.duration;
        item.width = info.width;
        item.height = info.height;
        item.videoCodec = info.videoCodec;
        item.audioCodec = info.audioCodec;
      }
      if (isVideoTelegramFriendly(info, ext)) {
        item.sendType = 'video';
      } else {
        const remuxPath = path.join(path.dirname(file), `${path.basename(file, path.extname(file))}.remux.mp4`);
        const remuxed = await remuxToMp4({ input: file, output: remuxPath, tools, signal });
        let accepted = false;
        if (remuxed) {
          const info2 = await probeMedia({ file: remuxPath, tools, signal });
          if (info2?.videoCodec === 'h264' && (!info2.audioCodec || ['aac', 'mp3'].includes(info2.audioCodec))) {
            const newSize = await fileSize(remuxPath);
            if (newSize > 0) {
              await fsp.rm(file, { force: true }).catch(() => {});
              item.localPath = remuxPath;
              item.localName = path.basename(remuxPath);
              item.size = newSize;
              item.duration = info2.duration;
              item.width = info2.width;
              item.height = info2.height;
              item.videoCodec = info2.videoCodec;
              item.audioCodec = info2.audioCodec;
              item.sendType = 'video';
              accepted = true;
            }
          }
        }
        if (!accepted) {
          await fsp.rm(remuxPath, { force: true }).catch(() => {});
          item.sendType = 'document';
          item.documentReason = 'codec';
        }
      }
    }
    items.push(item);
  }
  return items;
}

export function buildCaption({ lang = 'ar', platform = 'generic', meta = {}, items = [], totalBytes = 0, mode = 'video' }) {
  const L = normalizeLanguage(lang) || defaultLanguage();
  const platformLabel = t(L, `platforms.${platform}`);
  const title = meta.title
    ? truncate(meta.title, 150)
    : t(L, mode === 'audio' ? 'caption.default_audio' : 'caption.default_video', { platform: platformLabel });
  const lines = [`<b>${escapeHtml(title)}</b>`];
  if (meta.uploader) lines.push(escapeHtml(truncate(meta.uploader, 60)));
  lines.push(t(L, 'caption.files', { count: items.length, size: formatBytes(totalBytes) }));
  return lines.join('\n');
}

/**
 * Builds the optional follow-up message containing the post's full description/caption.
 * Returns null when there is no meaningful description or it duplicates the title.
 */
export function buildDescriptionMessage(lang, description, title = '') {
  const raw = typeof description === 'string' ? description.trim() : '';
  if (!raw) return null;
  if (title && raw === String(title).trim()) return null;
  const L = normalizeLanguage(lang) || defaultLanguage();
  const header = escapeHtml(t(L, 'description.header'));
  const source = raw.length > 6000 ? raw.slice(0, 6000) : raw;
  let lo = 0;
  let hi = source.length;
  let best = '';
  while (lo <= hi) {
    const mid = Math.floor((lo + hi) / 2);
    const candidate = escapeHtml(source.slice(0, mid).trimEnd()) + (mid < raw.length ? '…' : '');
    if (candidate.length <= 3800) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (!best) best = '…';
  return `<b>${header}</b>\n${best}`;
}

/** Sends a description follow-up message; failures are logged and never fail the job. */
export async function sendDescriptionMessage(bot, chatId, descriptionHtml) {
  if (!descriptionHtml) return false;
  try {
    await callTelegram(() =>
      bot.api.sendMessage(chatId, descriptionHtml, {
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
      }),
    );
    return true;
  } catch (err) {
    logger.warn('description message failed', { error: describeTelegramError(err) });
    return false;
  }
}

function extractFileInfo(message) {
  if (!message) return null;
  if (message.video) return { file_id: message.video.file_id, file_unique_id: message.video.file_unique_id };
  if (message.animation) return { file_id: message.animation.file_id, file_unique_id: message.animation.file_unique_id };
  if (message.audio) return { file_id: message.audio.file_id, file_unique_id: message.audio.file_unique_id };
  if (message.document) return { file_id: message.document.file_id, file_unique_id: message.document.file_unique_id };
  if (Array.isArray(message.photo) && message.photo.length > 0) {
    const p = message.photo[message.photo.length - 1];
    return { file_id: p.file_id, file_unique_id: p.file_unique_id };
  }
  return null;
}

async function sendViaMethod({ bot, chatId, sendType, media, caption, keyboard, meta, source }) {
  const extra = {};
  if (caption) {
    extra.caption = caption;
    extra.parse_mode = 'HTML';
  }
  if (keyboard) extra.reply_markup = keyboard;
  if (sendType === 'photo') {
    return bot.api.sendPhoto(chatId, media, extra);
  }
  if (sendType === 'video') {
    if (source.width) extra.width = source.width;
    if (source.height) extra.height = source.height;
    if (source.duration) extra.duration = Math.round(source.duration);
    extra.supports_streaming = true;
    return bot.api.sendVideo(chatId, media, extra);
  }
  if (sendType === 'audio') {
    if (source.duration) extra.duration = Math.round(source.duration);
    if (meta?.title) extra.title = truncate(meta.title, 60);
    if (meta?.uploader) extra.performer = truncate(meta.uploader, 60);
    return bot.api.sendAudio(chatId, media, extra);
  }
  return bot.api.sendDocument(chatId, media, extra);
}

/**
 * Sends one item from a local file or a Telegram file_id. If Telegram rejects the
 * preferred type (400) and a local file exists, it retries as a document.
 */
async function sendSingleSource({ bot, chatId, sendType, localPath, fileId, fileName, caption, keyboard, meta, width, height, duration }) {
  const source = { width, height, duration };
  const buildMedia = () => (fileId ? fileId : new InputFile(localPath, fileName || path.basename(localPath)));
  try {
    const media = buildMedia();
    return await callTelegram(() => sendViaMethod({ bot, chatId, sendType, media, caption, keyboard, meta, source }));
  } catch (err) {
    if (sendType !== 'document' && localPath && err instanceof GrammyError && err.error_code === 400) {
      logger.warn('send as preferred type failed, retrying as document', {
        sendType,
        error: describeTelegramError(err),
      });
      return callTelegram(() =>
        sendViaMethod({
          bot,
          chatId,
          sendType: 'document',
          media: new InputFile(localPath, fileName || path.basename(localPath)),
          caption,
          keyboard,
          meta,
          source: {},
        }),
      );
    }
    throw err;
  }
}

/**
 * Sends prepared items to a chat. Albums (2+ photos/videos) go in media groups of 10;
 * anything else is sent individually. Returns [{ item, message }] for every sent item.
 */
export async function sendPrepared({ bot, chatId, items, caption, keyboard, meta = {} }) {
  const results = [];
  let lastError = null;

  if (items.length === 1) {
    const it = items[0];
    const msg = await sendSingleSource({
      bot,
      chatId,
      sendType: it.sendType,
      localPath: it.localPath,
      fileId: null,
      fileName: it.localName,
      caption,
      keyboard,
      meta,
      width: it.width,
      height: it.height,
      duration: it.duration,
    });
    return [{ item: it, message: msg }];
  }

  const albumbable = items.every((it) => it.sendType === 'photo' || it.sendType === 'video');
  if (albumbable) {
    for (let start = 0; start < items.length; start += 10) {
      const chunk = items.slice(start, start + 10);
      try {
        const payload = chunk.map((it, idx) => {
          const entry = { type: it.sendType, media: new InputFile(it.localPath, it.localName) };
          if (it.sendType === 'video') {
            entry.supports_streaming = true;
            if (it.width) entry.width = it.width;
            if (it.height) entry.height = it.height;
            if (it.duration) entry.duration = Math.round(it.duration);
          }
          if (start === 0 && idx === 0) {
            entry.caption = caption;
            entry.parse_mode = 'HTML';
          }
          return entry;
        });
        const msgs = await callTelegram(() => bot.api.sendMediaGroup(chatId, payload));
        msgs.forEach((msg, idx) => results.push({ item: chunk[idx], message: msg }));
      } catch (groupErr) {
        logger.warn('sendMediaGroup failed; falling back to individual sends', { error: describeTelegramError(groupErr) });
        for (let idx = 0; idx < chunk.length; idx += 1) {
          const it = chunk[idx];
          try {
            const msg = await sendSingleSource({
              bot,
              chatId,
              sendType: it.sendType,
              localPath: it.localPath,
              fileId: null,
              fileName: it.localName,
              caption: start === 0 && idx === 0 ? caption : undefined,
              keyboard: undefined,
              meta,
              width: it.width,
              height: it.height,
              duration: it.duration,
            });
            results.push({ item: it, message: msg });
          } catch (err) {
            lastError = err;
            logger.warn('individual send failed', { file: it.localName, error: describeTelegramError(err) });
          }
        }
      }
    }
  } else {
    for (let idx = 0; idx < items.length; idx += 1) {
      const it = items[idx];
      try {
        const msg = await sendSingleSource({
          bot,
          chatId,
          sendType: it.sendType,
          localPath: it.localPath,
          fileId: null,
          fileName: it.localName,
          caption: idx === 0 ? caption : undefined,
          keyboard: idx === 0 ? keyboard : undefined,
          meta,
          width: it.width,
          height: it.height,
          duration: it.duration,
        });
        results.push({ item: it, message: msg });
      } catch (err) {
        lastError = err;
        logger.warn('individual send failed', { file: it.localName, error: describeTelegramError(err) });
      }
    }
  }

  if (results.length === 0) throw lastError || new Error('No media could be delivered');
  return results;
}

function cacheItemSource(cacheEntry, item, filesDir) {
  const localPath = item.local_name ? path.join(filesDir, cacheEntry.cache_key, item.local_name) : null;
  return {
    cacheItem: item,
    sendType: item.send_type,
    fileId: item.file_id || null,
    localPath,
    fileName: item.local_name,
    width: item.width,
    height: item.height,
    duration: item.duration,
  };
}

function toCacheItemFromPrepared(item, fileInfo) {
  return {
    kind: item.kind,
    send_type: item.sendType,
    file_id: fileInfo?.file_id || null,
    file_unique_id: fileInfo?.file_unique_id || null,
    local_name: item.localName,
    size: item.size,
    width: item.width || null,
    height: item.height || null,
    duration: item.duration ? Math.round(item.duration) : null,
  };
}

/** Builds cache records from a fresh delivery result. */
export function buildCacheItems(results) {
  return results.map(({ item, message }) => toCacheItemFromPrepared(item, extractFileInfo(message)));
}

/**
 * Resends cached media using Telegram file_ids, with local-file fallback.
 * Throws CacheUnavailableError when neither file_ids nor local files can be used.
 */
export async function sendCached({ bot, chatId, cacheEntry, filesDir, keyboard, caption }) {
  const items = Array.isArray(cacheEntry.items) ? cacheEntry.items : [];
  if (items.length === 0) throw new CacheUnavailableError('empty cache entry');
  const finalCaption = caption ?? cacheEntry.caption ?? undefined;
  const sources = items.map((item) => cacheItemSource(cacheEntry, item, filesDir));
  const results = [];
  let lastError = null;

  async function localExists(src) {
    if (!src.localPath) return false;
    try {
      const st = await fsp.stat(src.localPath);
      return st.isFile() && st.size > 0;
    } catch {
      return false;
    }
  }

  async function sendOne(src, withCaption, withKeyboard) {
    const cap = withCaption ? finalCaption : undefined;
    const kb = withKeyboard ? keyboard : undefined;
    if (src.fileId) {
      try {
        const media = await callTelegram(() =>
          sendViaMethod({
            bot,
            chatId,
            sendType: src.sendType,
            media: src.fileId,
            caption: cap,
            keyboard: kb,
            meta: {},
            source: src,
          }),
        );
        return media;
      } catch (err) {
        if (!(await localExists(src))) throw err;
        logger.warn('file_id resend failed, falling back to local file', { error: describeTelegramError(err) });
      }
    }
    if (!(await localExists(src))) throw new CacheUnavailableError('missing local cache file');
    return sendSingleSource({
      bot,
      chatId,
      sendType: src.sendType,
      localPath: src.localPath,
      fileId: null,
      fileName: src.fileName,
      caption: cap,
      keyboard: kb,
      meta: {},
      width: src.width,
      height: src.height,
      duration: src.duration,
    });
  }

  if (sources.length === 1) {
    const msg = await sendOne(sources[0], true, true);
    return [{ cacheItem: sources[0].cacheItem, message: msg }];
  }

  const albumbable = sources.every((s) => s.sendType === 'photo' || s.sendType === 'video');
  if (albumbable) {
    for (let start = 0; start < sources.length; start += 10) {
      const chunk = sources.slice(start, start + 10);
      try {
        const payload = [];
        for (let idx = 0; idx < chunk.length; idx += 1) {
          const src = chunk[idx];
          let mediaValue;
          if (src.fileId) mediaValue = src.fileId;
          else if (await localExists(src)) mediaValue = new InputFile(src.localPath, src.fileName);
          else throw new CacheUnavailableError('missing cached media');
          const entry = { type: src.sendType, media: mediaValue };
          if (src.sendType === 'video') {
            entry.supports_streaming = true;
            if (src.width) entry.width = src.width;
            if (src.height) entry.height = src.height;
            if (src.duration) entry.duration = Math.round(src.duration);
          }
          if (start === 0 && idx === 0 && finalCaption) {
            entry.caption = finalCaption;
            entry.parse_mode = 'HTML';
          }
          payload.push(entry);
        }
        const msgs = await callTelegram(() => bot.api.sendMediaGroup(chatId, payload));
        msgs.forEach((msg, idx) => results.push({ cacheItem: chunk[idx].cacheItem, message: msg }));
      } catch (groupErr) {
        logger.warn('cached sendMediaGroup failed; falling back to individual sends', { error: describeTelegramError(groupErr) });
        for (let idx = 0; idx < chunk.length; idx += 1) {
          const src = chunk[idx];
          try {
            const msg = await sendOne(src, start === 0 && idx === 0, false);
            results.push({ cacheItem: src.cacheItem, message: msg });
          } catch (err) {
            lastError = err;
            logger.warn('cached individual send failed', { error: describeTelegramError(err) });
          }
        }
      }
    }
  } else {
    for (let idx = 0; idx < sources.length; idx += 1) {
      const src = sources[idx];
      try {
        const msg = await sendOne(src, idx === 0, idx === 0);
        results.push({ cacheItem: src.cacheItem, message: msg });
      } catch (err) {
        lastError = err;
        logger.warn('cached individual send failed', { error: describeTelegramError(err) });
      }
    }
  }

  if (results.length === 0) {
    if (lastError instanceof CacheUnavailableError) throw lastError;
    throw lastError || new CacheUnavailableError('no cached media delivered');
  }
  return results;
}

/** Updates cache items with file_ids/file info returned by a cached resend. */
export function mergeCacheFileIds(items, results) {
  const byLocal = new Map(results.map((r) => [r.cacheItem.local_name, r]));
  return items.map((item) => {
    const matched = byLocal.get(item.local_name);
    if (!matched) return item;
    const info = extractFileInfo(matched.message);
    if (!info) return item;
    return { ...item, file_id: info.file_id || item.file_id, file_unique_id: info.file_unique_id || item.file_unique_id };
  });
}
