import { runProcess } from './runner.mjs';
import { resolveSnapchatMedia } from './snapchat.mjs';
import { fetchTikTokPhotoPost, parseTikTokPostUrl } from './tiktok.mjs';

const PHOTO_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp', 'tif', 'tiff', 'avif', 'heic', 'heif']);
const VIDEO_EXTS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'flv', 'ts', '3gp', 'mpg', 'mpeg', 'ogv']);
const AUDIO_EXTS = new Set(['mp3', 'm4a', 'ogg', 'oga', 'opus', 'wav', 'flac', 'aac', 'wma']);

export function unknownProbe(source = null) {
  return { ok: false, kind: 'unknown', hasAudio: null, photoCount: 0, videoCount: 0, audioCount: 0, itemCount: 0, source };
}

function extFromUrl(raw) {
  try {
    const name = decodeURIComponent(String(raw).split('?')[0].split('#')[0]).split('/').pop() || '';
    const m = name.toLowerCase().match(/\.([a-z0-9]{2,5})$/);
    return m ? m[1] : '';
  } catch {
    return '';
  }
}

/**
 * Summarizes detected media into the card/probe shape.
 * kind: photo | video | mixed | audio | unknown.
 */
export function summarizeProbe({
  photoCount = 0,
  videoCount = 0,
  audioCount = 0,
  hasAudio = null,
  source = null,
} = {}) {
  const photos = Math.max(0, Number(photoCount) || 0);
  const videos = Math.max(0, Number(videoCount) || 0);
  const audios = Math.max(0, Number(audioCount) || 0);
  const itemCount = photos + videos + audios;
  if (itemCount === 0) return unknownProbe(source);
  let kind = 'unknown';
  if (photos > 0 && videos > 0) kind = 'mixed';
  else if (videos > 0) kind = 'video';
  else if (photos > 0) kind = 'photo';
  else if (audios > 0) kind = 'audio';
  // A photo-only result never carries audio; videos default to unknown unless proven.
  if (photos > 0 && videos === 0 && audios === 0) hasAudio = false;
  if (audios > 0) hasAudio = true;
  return {
    ok: true,
    kind,
    hasAudio: hasAudio === true ? true : hasAudio === false ? false : null,
    photoCount: photos,
    videoCount: videos,
    audioCount: audios,
    itemCount,
    source,
  };
}

/** Extracts follow-up URLs from gallery-dl `[6, url, meta]` Queue messages (e.g. Instagram /share/ links). */
export function parseGalleryDlQueuedUrls(stdout) {
  let data;
  try {
    data = JSON.parse(String(stdout || '').trim());
  } catch {
    return [];
  }
  if (!Array.isArray(data)) return [];
  const urls = [];
  for (const msg of data) {
    if (Array.isArray(msg) && msg[0] === 6 && typeof msg[1] === 'string' && /^https?:\/\//i.test(msg[1])) {
      urls.push(msg[1]);
    }
  }
  return urls;
}

/** Parses `gallery-dl -j` output into media counts (type 3 = URL media entries). */
export function parseGalleryDlProbe(stdout) {
  let data;
  try {
    data = JSON.parse(String(stdout || '').trim());
  } catch {
    return null;
  }
  if (!Array.isArray(data)) return null;
  let photos = 0;
  let videos = 0;
  let audios = 0;
  for (const msg of data) {
    if (!Array.isArray(msg) || msg[0] !== 3 || typeof msg[1] !== 'string') continue;
    const meta = msg[2] && typeof msg[2] === 'object' ? msg[2] : {};
    const ext = String(meta.extension || meta.ext || '').toLowerCase().replace(/^\./, '') || extFromUrl(msg[1]);
    if (PHOTO_EXTS.has(ext)) photos += 1;
    else if (VIDEO_EXTS.has(ext)) videos += 1;
    else if (AUDIO_EXTS.has(ext)) audios += 1;
  }
  if (photos + videos + audios === 0) return null;
  return summarizeProbe({
    photoCount: photos,
    videoCount: videos,
    audioCount: audios,
    // gallery-dl doesn't expose audio streams; videos generally carry sound.
    hasAudio: videos > 0 ? true : audios > 0 ? true : false,
    source: 'gallery-dl',
  });
}

function classifyYtEntry(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const formats = Array.isArray(entry.formats) ? entry.formats : [];
  if (formats.length > 0) {
    const hasVideo = formats.some((f) => f && f.vcodec && f.vcodec !== 'none');
    const hasAudio = formats.some((f) => f && f.acodec && f.acodec !== 'none');
    if (hasVideo) return { type: 'video', hasAudio };
    if (hasAudio) return { type: 'audio', hasAudio: true };
  }
  if (entry.vcodec !== undefined || entry.acodec !== undefined) {
    const hasVideo = Boolean(entry.vcodec && entry.vcodec !== 'none');
    const hasAudio = Boolean(entry.acodec && entry.acodec !== 'none');
    if (hasVideo) return { type: 'video', hasAudio };
    if (hasAudio) return { type: 'audio', hasAudio: true };
  }
  const ext = String(entry.ext || extFromUrl(entry.url || entry.webpage_url || '')).toLowerCase().replace(/^\./, '');
  if (PHOTO_EXTS.has(ext)) return { type: 'photo', hasAudio: false };
  if (AUDIO_EXTS.has(ext)) return { type: 'audio', hasAudio: true };
  if (VIDEO_EXTS.has(ext)) return { type: 'video', hasAudio: null };
  return null;
}

/** Parses `yt-dlp -J` metadata (single video or playlist/carousel entries) into media counts. */
export function parseYtDlpProbe(info) {
  if (!info || typeof info !== 'object') return null;
  const entries = Array.isArray(info.entries) ? info.entries.filter(Boolean) : [];
  const list = info._type === 'playlist' && entries.length > 0 ? entries : [info];
  let photos = 0;
  let videos = 0;
  let audios = 0;
  let audioTrue = false;
  let audioFalse = false;
  let audioUnknown = false;
  for (const entry of list) {
    if (entry && Array.isArray(entry.entries) && entry.entries.length > 0) {
      const nested = parseYtDlpProbe({ ...entry, _type: 'playlist' });
      if (nested) {
        photos += nested.photoCount;
        videos += nested.videoCount;
        audios += nested.audioCount;
        if (nested.hasAudio === true) audioTrue = true;
        if (nested.hasAudio === false) audioFalse = true;
      }
      continue;
    }
    const cls = classifyYtEntry(entry);
    if (!cls) continue;
    if (cls.type === 'photo') photos += 1;
    else if (cls.type === 'video') videos += 1;
    else if (cls.type === 'audio') audios += 1;
    if (cls.type === 'video' || cls.type === 'audio') {
      if (cls.hasAudio === true) audioTrue = true;
      else if (cls.hasAudio === false) audioFalse = true;
      else audioUnknown = true;
    }
  }
  if (photos + videos + audios === 0) return null;
  let hasAudio = null;
  if (audioTrue) hasAudio = true;
  else if (photos > 0 && videos === 0 && audios === 0) hasAudio = false;
  else if (audioUnknown) hasAudio = null;
  else if (audioFalse) hasAudio = false;
  return summarizeProbe({
    photoCount: photos,
    videoCount: videos,
    audioCount: audios,
    hasAudio,
    source: 'yt-dlp',
  });
}

async function probeWithGalleryDl({ url, platform, tools, config, signal, timeoutMs = 15_000, maxItems = 20, logger, depth = 0 }) {
  const args = [
    '--config-ignore',
    '-j',
    '--no-colors',
    '--http-timeout',
    '15',
    '-R',
    '1',
    '--range',
    `1-${Math.max(1, Math.min(Number(maxItems) || 20, 20))}`,
  ];
  const cookieFile = tools?.cookieFileFor?.(platform);
  if (cookieFile) args.push('-C', cookieFile);
  if (config?.proxyUrl) args.push('--proxy', config.proxyUrl);
  args.push('--', url);
  const command = tools?.resolveGalleryDl?.();
  if (!command) return null;
  const res = await runProcess({
    command,
    args,
    env: tools.childEnv?.() || process.env,
    timeoutMs,
    signal,
    maxTailChars: 700_000,
    label: 'probe-gallery-dl',
  });
  if (res.spawnError || res.timedOut || res.aborted || res.code !== 0) {
    logger?.debug?.('gallery-dl probe failed', { url, code: res.code, timedOut: res.timedOut, raw: String(res.stderrTail || '').slice(-300) });
    return null;
  }
  const direct = parseGalleryDlProbe(res.stdoutTail);
  if (direct) return direct;
  // gallery-dl occasionally emits a Queue message (`[6, resolvedUrl, meta]`) for share links,
  // e.g. Instagram /share/<token> -> /p/<shortcode>/?jplx=... — probe the resolved URL once.
  if (depth < 1) {
    const queued = parseGalleryDlQueuedUrls(res.stdoutTail);
    if (queued.length > 0 && queued[0] !== url && !signal?.aborted) {
      return probeWithGalleryDl({ url: queued[0], platform, tools, config, signal, timeoutMs, maxItems, logger, depth: depth + 1 });
    }
  }
  return null;
}

async function probeWithYtDlp({ url, platform, tools, config, signal, timeoutMs = 18_000, maxItems = 20, logger }) {
  const args = [
    '--ignore-config',
    '--dump-single-json',
    '--no-warnings',
    '--no-colors',
    '--socket-timeout',
    '15',
    '--retries',
    '1',
    '--extractor-retries',
    '1',
    '--playlist-items',
    `1-${Math.max(1, Math.min(Number(maxItems) || 20, 20))}`,
  ];
  const cookieFile = tools?.cookieFileFor?.(platform);
  if (cookieFile) args.push('--cookies', cookieFile);
  if (config?.proxyUrl) args.push('--proxy', config.proxyUrl);
  if (config?.potProviderUrl) args.push('--extractor-args', `youtubepot-bgutilhttp:base_url=${config.potProviderUrl}`);
  args.push('--', url);
  const command = tools?.resolveYtDlp?.();
  if (!command) return null;
  const res = await runProcess({
    command,
    args,
    env: tools.childEnv?.() || process.env,
    timeoutMs,
    signal,
    maxTailChars: 900_000,
    label: 'probe-yt-dlp',
  });
  if (res.spawnError || res.timedOut || res.aborted || res.code !== 0) {
    logger?.debug?.('yt-dlp probe failed', { url, code: res.code, timedOut: res.timedOut, raw: String(res.stderrTail || '').slice(-300) });
    return null;
  }
  let info;
  try {
    info = JSON.parse(String(res.stdoutTail || '').trim());
  } catch {
    return null;
  }
  return parseYtDlpProbe(info);
}

function probeOrder(platform, url) {
  let pathname = '';
  let host = '';
  try {
    const u = new URL(url);
    pathname = u.pathname;
    host = u.hostname.toLowerCase();
  } catch {
    /* ignore */
  }
  switch (platform) {
    case 'instagram':
      return /^\/(p|share)\//.test(pathname) ? ['gallery-dl', 'yt-dlp'] : ['yt-dlp', 'gallery-dl'];
    case 'pinterest':
      return ['gallery-dl', 'yt-dlp'];
    case 'twitter':
      return host === 't.co' ? ['yt-dlp', 'gallery-dl'] : ['gallery-dl', 'yt-dlp'];
    case 'tiktok':
      return ['yt-dlp', 'gallery-dl'];
    default:
      return ['yt-dlp', 'gallery-dl'];
  }
}

/**
 * Best-effort content probe for the link card (no media download).
 * Always resolves (returns unknownProbe on failure) and respects a 25s overall budget.
 */
export async function probeContent({
  url,
  platform,
  tools,
  config,
  settings,
  signal,
  logger,
  timeoutMs = 18_000,
} = {}) {
  const maxItems = Math.max(1, Number(settings?.maxAlbumItems) || 20);
  const budget = AbortSignal.timeout(26_000);
  const combined = signal ? AbortSignal.any([signal, budget]) : budget;
  try {
    // Platforms with reliable, predictable media: skip a network probe to keep the card instant.
    if (platform === 'youtube' || platform === 'facebook') {
      return summarizeProbe({ videoCount: 1, photoCount: 0, hasAudio: true, source: 'platform-default' });
    }

    if (platform === 'snapchat') {
      const parsed = await resolveSnapchatMedia({ url, tools, signal: combined, timeoutMs: timeoutMs + 5000, logger });
      if (!parsed.items.length) return unknownProbe('snapchat-web');
      const videos = parsed.items.filter((it) => it.kind === 'video').length;
      const photos = parsed.items.filter((it) => it.kind === 'image').length;
      return summarizeProbe({
        photoCount: photos,
        videoCount: videos,
        hasAudio: videos > 0,
        source: 'snapchat-web',
      });
    }

    if (platform === 'tiktok' && parseTikTokPostUrl(url)?.type === 'photo') {
      try {
        const post = await fetchTikTokPhotoPost({
          url,
          tools,
          config,
          signal: combined,
          timeoutMs: timeoutMs + 7000,
          logger,
        });
        return summarizeProbe({
          photoCount: Array.isArray(post.images) ? post.images.length : 0,
          videoCount: 0,
          hasAudio: post.hasAudio === true,
          source: 'tiktok-photos',
        });
      } catch (err) {
        logger?.debug?.('tiktok photo probe failed', { url, error: err.message });
        return unknownProbe('tiktok-photos');
      }
    }

    for (const engine of probeOrder(platform, url)) {
      if (combined.aborted) break;
      let result = null;
      if (engine === 'gallery-dl') {
        result = await probeWithGalleryDl({ url, platform, tools, config, signal: combined, timeoutMs, maxItems, logger });
      } else if (engine === 'yt-dlp') {
        result = await probeWithYtDlp({ url, platform, tools, config, signal: combined, timeoutMs, maxItems, logger });
      }
      if (result?.ok) return result;
    }
  } catch (err) {
    logger?.debug?.('content probe failed', { url, platform, error: err?.message || String(err) });
  }
  return unknownProbe();
}
