import fsp from 'node:fs/promises';
import path from 'node:path';
import { AppError } from '../core/errors.mjs';

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const KNOWN_IMAGE_EXTS = new Set(['jpg', 'jpeg', 'png', 'webp', 'gif', 'avif']);
const KNOWN_VIDEO_EXTS = new Set(['mp4', 'm4v', 'mov', 'webm', 'mkv']);

/** Identifies which Snapchat public content a URL points to (spotlight, highlight, story, short link...). */
export function parseSnapchatTarget(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return { type: 'unknown', user: null, id: null };
  }
  const host = u.hostname.toLowerCase();
  let p = u.pathname;
  try {
    p = decodeURIComponent(p);
  } catch {
    /* keep raw path */
  }
  let m;
  if ((m = p.match(/^\/(?:@([^/]+)\/)?spotlight\/([^/]+)/i))) {
    return { type: 'spotlight', user: m[1] ? m[1].replace(/^@/, '') : null, id: m[2] };
  }
  if ((m = p.match(/^\/@([^/]+)\/highlight\/([^/]+)/i))) {
    return { type: 'highlight', user: m[1].replace(/^@/, ''), id: m[2] };
  }
  if ((m = p.match(/^\/@([^/]+)\/stories(?:\/|$)/i))) {
    return { type: 'stories', user: m[1].replace(/^@/, ''), id: null };
  }
  if ((m = p.match(/^\/@([^/]+)\/story\/([^/]+)/i))) {
    return { type: 'story', user: m[1].replace(/^@/, ''), id: m[2] };
  }
  if ((m = p.match(/^\/add\/([^/]+)\/([^/]+)/i))) {
    return { type: 'story', user: m[1].replace(/^@/, ''), id: m[2] };
  }
  if ((m = p.match(/^\/add\/([^/]+)\/?$/i))) {
    return { type: 'profile', user: m[1].replace(/^@/, ''), id: null };
  }
  if ((m = p.match(/^\/s\/([^/]+)\/([^/]+)/i))) {
    return { type: 'story', user: m[1].replace(/^@/, ''), id: m[2] };
  }
  if ((m = p.match(/^\/s\/([^/]+)\/?$/i))) {
    return { type: 'stories', user: m[1].replace(/^@/, ''), id: null };
  }
  if ((m = p.match(/^\/@([^/]+)\/([^/]+)/i))) {
    return { type: 'story', user: m[1].replace(/^@/, ''), id: m[2] };
  }
  if ((m = p.match(/^\/@([^/]+)\/?$/i))) {
    return { type: 'profile', user: m[1].replace(/^@/, ''), id: null };
  }
  if (host === 't.snapchat.com' || /^\/t\//i.test(p)) {
    return { type: 'short', user: null, id: null };
  }
  return { type: 'unknown', user: null, id: null };
}

function decodeHtmlEntities(value) {
  return String(value || '')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16) || 0))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(Number(dec) || 0))
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function extractMeta(html, property) {
  const esc = property.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${esc}["'][^>]+content=["']([^"']*)["']`, 'i'),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${esc}["']`, 'i'),
  ];
  for (const re of patterns) {
    const m = html.match(re);
    if (m) return decodeHtmlEntities(m[1]);
  }
  return null;
}

/** Decodes Next.js App Router RSC chunks (`self.__next_f.push([1,"..."])`) into one payload string. */
export function decodeNextFlight(html) {
  const chunks = [];
  const re = /self\.__next_f\.push\(\[1,"((?:[^"\\]|\\.)*)"\]\)/g;
  for (const m of String(html || '').matchAll(re)) {
    try {
      chunks.push(JSON.parse(`"${m[1]}"`));
    } catch {
      /* skip malformed chunk */
    }
  }
  return chunks.join('');
}

/** Extracts a balanced JSON object starting at text[start] === '{'. */
function extractJsonObject(text, start) {
  if (text[start] !== '{') return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === '{') {
      depth += 1;
    } else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function scanJsonObjects(text, key, limit = 120) {
  const marker = `"${key}":`;
  const out = [];
  let pos = 0;
  while (out.length < limit) {
    const idx = text.indexOf(marker, pos);
    if (idx < 0) break;
    let i = idx + marker.length;
    while (i < text.length && /\s/.test(text[i])) i += 1;
    if (text[i] === '{') {
      const obj = extractJsonObject(text, i);
      if (obj) out.push(obj);
      pos = i + 1;
    } else {
      pos = idx + marker.length;
    }
  }
  return out;
}

function jsonStringField(text, key) {
  const m = String(text || '').match(new RegExp(`"${key}":"((?:[^"\\\\]|\\\\.)*)"`));
  if (!m) return null;
  try {
    return JSON.parse(`"${m[1]}"`);
  } catch {
    return null;
  }
}

function normalizeMediaItems(items) {
  const out = [];
  const seen = new Set();
  for (const raw of items || []) {
    if (!raw || typeof raw !== 'object') continue;
    const kind = raw.kind === 'video' ? 'video' : raw.kind === 'image' || raw.kind === 'photo' ? 'image' : null;
    const src = typeof raw.src === 'string' ? raw.src : typeof raw.videoUrl === 'string' ? raw.videoUrl : null;
    if (!kind || !src || !/^https?:\/\//i.test(src) || seen.has(src)) continue;
    seen.add(src);
    out.push({ kind, id: raw.id || null, src });
  }
  return out;
}

function spotlightVideoToItem(video) {
  if (!video || !video.videoUrl) return null;
  return { kind: 'video', id: video.id || video.rawSnapId || null, src: video.videoUrl };
}

/**
 * Pure parser for a Snapchat public page (RSC App Router pages and old pages with og:video).
 * Returns media items plus basic metadata.
 */
export function parseSnapchatHtml(html, { url = '', finalUrl = '' } = {}) {
  const effectiveUrl = finalUrl || url;
  const finalTarget = parseSnapchatTarget(effectiveUrl);
  const originalTarget = parseSnapchatTarget(url);
  const target =
    finalTarget.type !== 'unknown' && finalTarget.type !== 'short' ? finalTarget : originalTarget;

  const ogVideo = extractMeta(html, 'og:video:secure_url') || extractMeta(html, 'og:video');
  const ogTitle = extractMeta(html, 'og:title');
  const ogDescription = extractMeta(html, 'og:description');
  const flight = decodeNextFlight(html);

  const playbacks = scanJsonObjects(flight, 'playback');
  const spotlightVideos = [];
  const storySequences = [];
  for (const pb of playbacks) {
    if (!pb || typeof pb !== 'object') continue;
    if (pb.kind === 'spotlight' && pb.video?.videoUrl) spotlightVideos.push(pb.video);
    if (pb.kind === 'story' && Array.isArray(pb.sequence?.items)) {
      storySequences.push(normalizeMediaItems(pb.sequence.items));
    }
  }
  // Highlight pages embed a bare `"sequence":{...}` payload (no playback wrapper).
  const bareSequences = scanJsonObjects(flight, 'sequence')
    .filter((seq) => Array.isArray(seq?.items))
    .map((seq) => normalizeMediaItems(seq.items))
    .filter((items) => items.length > 0);

  let items = [];
  let selectedVideo = null;

  if (target.type === 'spotlight') {
    selectedVideo =
      spotlightVideos.find((v) => v.id === target.id || v.rawSnapId === target.id) ||
      (spotlightVideos.length === 1 ? spotlightVideos[0] : null);
    if (selectedVideo) items = normalizeMediaItems([spotlightVideoToItem(selectedVideo)]);
    if (!selectedVideo && ogVideo) items = [{ kind: 'video', id: target.id, src: ogVideo }];
    // If multiple unrelated spotlight recommendations exist, prefer og:video for this exact page.
    if (target.id && selectedVideo && !items.length && ogVideo) items = [{ kind: 'video', id: target.id, src: ogVideo }];
  } else if (target.type === 'highlight') {
    const candidates = bareSequences.length > 0 ? bareSequences : storySequences;
    if (candidates.length > 0) items = candidates[0];
    if (items.length === 0 && ogVideo) items = [{ kind: 'video', src: ogVideo }];
  } else if (target.type === 'story' && target.id) {
    const allStoryItems = [...storySequences.flat(), ...bareSequences.flat()];
    const match = allStoryItems.find((it) => it.id === target.id);
    if (match) items = [match];
    else if (ogVideo) items = [{ kind: 'video', id: target.id, src: ogVideo }];
  } else if (target.type === 'stories') {
    if (storySequences.length > 0) items = storySequences[0];
    if (items.length === 0 && bareSequences.length > 0) items = bareSequences[0];
    if (items.length === 0 && ogVideo) items = [{ kind: 'video', src: ogVideo }];
  } else {
    if (ogVideo) items = [{ kind: 'video', src: ogVideo }];
    else if (spotlightVideos.length > 0) items = normalizeMediaItems(spotlightVideos.map(spotlightVideoToItem));
  }

  items = normalizeMediaItems(items);
  const video = selectedVideo || spotlightVideos[0] || null;
  const uploader = video?.postingUsername || target.user || null;
  const embeddedCaption = jsonStringField(flight, 'embeddedTextCaption');
  const title = video?.creatorName || ogTitle || uploader || null;
  const description = embeddedCaption || ogDescription || null;

  return {
    target,
    items,
    title,
    description,
    uploader,
    pageUrl: effectiveUrl,
  };
}

async function cookieHeaderFor(tools, platform, hostname) {
  const file = tools?.cookieFileFor?.(platform);
  if (!file) return '';
  let raw;
  try {
    raw = await fsp.readFile(file, 'utf8');
  } catch {
    return '';
  }
  const host = String(hostname || '').toLowerCase();
  const pairs = [];
  for (let line of raw.split(/\r?\n/)) {
    if (line.startsWith('#HttpOnly_')) line = line.slice('#HttpOnly_'.length);
    if (!line || line.startsWith('#')) continue;
    const cols = line.split('\t');
    if (cols.length < 7) continue;
    const domain = cols[0].replace(/^\./, '').toLowerCase();
    if (!domain || (host !== domain && !host.endsWith(`.${domain}`))) continue;
    pairs.push(`${cols[5]}=${cols[6]}`);
  }
  return pairs.join('; ');
}

function mapFetchError(err, { signal, timeoutSignal, engine = 'snapchat-web' }) {
  if (signal?.aborted) return err;
  if (timeoutSignal?.aborted || err?.name === 'TimeoutError' || err?.name === 'AbortError') {
    return new AppError('TIMEOUT', { engine, raw: err?.message || 'request timed out' });
  }
  return new AppError('NETWORK', { engine, raw: err?.message || String(err) });
}

async function fetchSnapchatHtml({ url, tools, signal, timeoutMs = 30_000, label = 'snapchat-page' }) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  let hostname = 'www.snapchat.com';
  try {
    hostname = new URL(url).hostname;
  } catch {
    /* ignore */
  }
  const cookie = await cookieHeaderFor(tools, 'snapchat', hostname);
  const headers = {
    'user-agent': DESKTOP_UA,
    accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'en-US,en;q=0.9,ar;q=0.8',
  };
  if (cookie) headers.cookie = cookie;
  let res;
  try {
    res = await fetch(url, { headers, redirect: 'follow', signal: combined });
  } catch (err) {
    throw mapFetchError(err, { signal, timeoutSignal });
  }
  let html;
  try {
    html = await res.text();
  } catch (err) {
    throw mapFetchError(err, { signal, timeoutSignal });
  }
  if (!res.ok) {
    const code =
      res.status === 404 ? 'NOT_FOUND' : res.status === 403 ? 'FORBIDDEN' : res.status === 429 ? 'RATE_LIMITED' : 'NETWORK';
    throw new AppError(code, { engine: 'snapchat-web', raw: `${label} HTTP ${res.status} (${res.url || url})` });
  }
  return { html, finalUrl: res.url || url };
}

/** Fetches and parses a Snapchat page without downloading any media (used by probe + downloader). */
export async function resolveSnapchatMedia({ url, tools, signal, timeoutMs = 30_000, logger }) {
  logger?.debug?.('snapchat page fetch', { url });
  const { html, finalUrl } = await fetchSnapchatHtml({ url, tools, signal, timeoutMs });
  const parsed = parseSnapchatHtml(html, { url, finalUrl });
  logger?.debug?.('snapchat page parsed', {
    url,
    finalUrl,
    target: parsed.target.type,
    items: parsed.items.length,
    videos: parsed.items.filter((i) => i.kind === 'video').length,
    images: parsed.items.filter((i) => i.kind === 'image').length,
  });
  return parsed;
}

function extFromContentType(ct) {
  const v = String(ct || '').toLowerCase();
  if (v.includes('video/webm')) return 'webm';
  if (v.includes('video/quicktime')) return 'mov';
  if (v.includes('video/mp4')) return 'mp4';
  if (v.includes('image/png')) return 'png';
  if (v.includes('image/webp')) return 'webp';
  if (v.includes('image/avif')) return 'avif';
  if (v.includes('image/gif')) return 'gif';
  if (v.includes('image/jpeg') || v.includes('image/jpg')) return 'jpg';
  if (v.startsWith('video/')) return 'mp4';
  if (v.startsWith('image/')) return 'jpg';
  return null;
}

function extFromUrl(url) {
  try {
    const name = path.basename(new URL(url).pathname).toLowerCase();
    const m = name.match(/\.([a-z0-9]{2,5})$/);
    return m ? m[1] : null;
  } catch {
    return null;
  }
}

async function downloadToFile({ url, file, tools, referer, signal, maxBytes, timeoutMs = 5 * 60_000 }) {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
  let hostname = 'www.snapchat.com';
  try {
    hostname = new URL(url).hostname;
  } catch {
    /* ignore */
  }
  const cookie = await cookieHeaderFor(tools, 'snapchat', hostname);
  const headers = { 'user-agent': DESKTOP_UA, referer: referer || 'https://www.snapchat.com/', accept: '*/*' };
  if (cookie) headers.cookie = cookie;
  let res;
  try {
    res = await fetch(url, { headers, redirect: 'follow', signal: combined });
  } catch (err) {
    throw mapFetchError(err, { signal, timeoutSignal });
  }
  if (!res.ok) {
    const code =
      res.status === 404 ? 'NOT_FOUND' : res.status === 403 ? 'FORBIDDEN' : res.status === 429 ? 'RATE_LIMITED' : 'NETWORK';
    throw new AppError(code, { engine: 'snapchat-web', raw: `media HTTP ${res.status}` });
  }

  let fh;
  try {
    fh = await fsp.open(file, 'w');
    let total = 0;
    for await (const chunk of res.body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (maxBytes && total > maxBytes) {
        throw new AppError('FILE_TOO_LARGE', { engine: 'snapchat-web', raw: `exceeds ${maxBytes} bytes` });
      }
      await fh.write(buf);
    }
    await fh.close();
    fh = null;
    if (total <= 0) throw new AppError('NETWORK', { engine: 'snapchat-web', raw: 'media response was empty' });
  } catch (err) {
    if (fh) await fh.close().catch(() => {});
    await fsp.rm(file, { force: true }).catch(() => {});
    if (err instanceof AppError) throw err;
    throw mapFetchError(err, { signal, timeoutSignal });
  }

  return { size: (await fsp.stat(file)).size, contentType: res.headers.get('content-type') || '' };
}

/**
 * Downloads a Snapchat spotlight / highlight / story page's media (photos/videos).
 * When audioOnly is true only video items are fetched (the dispatcher converts them with ffmpeg).
 */
export async function downloadSnapchatMedia({
  url,
  outDir,
  tools,
  signal,
  logger,
  audioOnly = false,
  maxBytes = 0,
  timeoutMs = 30_000,
}) {
  const parsed = await resolveSnapchatMedia({ url, tools, signal, timeoutMs, logger });
  let items = parsed.items;
  if (audioOnly) items = items.filter((it) => it.kind === 'video');
  if (items.length === 0) {
    throw new AppError(audioOnly ? 'NO_AUDIO' : 'NO_MEDIA', {
      engine: 'snapchat-web',
      raw: `No ${audioOnly ? 'video/audio' : 'media'} found on Snapchat page (${parsed.target.type})`,
    });
  }
  await fsp.mkdir(outDir, { recursive: true });
  const files = [];
  for (let i = 0; i < items.length; i += 1) {
    const it = items[i];
    const urlExt = extFromUrl(it.src);
    const safeExt =
      it.kind === 'video'
        ? KNOWN_VIDEO_EXTS.has(urlExt)
          ? urlExt
          : 'mp4'
        : KNOWN_IMAGE_EXTS.has(urlExt)
          ? urlExt
          : 'jpg';
    const file = path.join(outDir, `${String(i + 1).padStart(2, '0')}.${safeExt}`);
    const info = await downloadToFile({
      url: it.src,
      file,
      tools,
      referer: parsed.pageUrl,
      signal,
      maxBytes,
    });
    // Prefer the response content-type when it identifies a more accurate media extension.
    const ctExt = extFromContentType(info.contentType);
    let finalFile = file;
    const ctValid =
      ctExt && (it.kind === 'video' ? KNOWN_VIDEO_EXTS.has(ctExt) : KNOWN_IMAGE_EXTS.has(ctExt));
    if (ctValid && ctExt !== safeExt) {
      const corrected = path.join(outDir, `${String(i + 1).padStart(2, '0')}.${ctExt}`);
      await fsp.rename(file, corrected).catch(() => {});
      finalFile = corrected;
    }
    files.push(finalFile);
  }
  return {
    files,
    items,
    info: {
      title: parsed.title || null,
      description: parsed.description || null,
      uploader: parsed.uploader || null,
    },
  };
}
