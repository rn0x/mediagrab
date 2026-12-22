import net from 'node:net';
import { sha256Hex } from '../util/time.mjs';
import { t, normalizeLanguage, defaultLanguage } from '../i18n/index.mjs';

export const PLATFORMS = {
  youtube: { name: 'يوتيوب' },
  tiktok: { name: 'تيك توك' },
  instagram: { name: 'إنستقرام' },
  facebook: { name: 'فيسبوك' },
  pinterest: { name: 'بنترست' },
  snapchat: { name: 'سناب شات' },
  twitter: { name: 'X (تويتر)' },
  generic: { name: 'موقع آخر' },
};

export const SUPPORTED_PLATFORMS = ['youtube', 'tiktok', 'instagram', 'facebook', 'pinterest', 'snapchat', 'twitter'];

const TRACKING_PARAMS = new Set([
  'utm_source', 'utm_medium', 'utm_campaign', 'utm_term', 'utm_content', 'utm_id', 'utm_name',
  'si', 'pp', 'feature', 'fbclid', 'igshid', 'igsh', 'mibextid', 'rdid', 's', 't',
  '_r', '_t', 'is_from_webapp', 'sender_device', 'web_id', 'ref', 'ref_src', 'ref_url',
  'share_id', 'share_url', 'app', 'lang', 'locale', 'hl', 'gl', 'themerefresh', 'themeRefresh',
  'img_index', 'img_index', 'slof', 'xmt', 'from', 'refer', 'referer',
]);

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

function hostMatches(host, domain) {
  return host === domain || host.endsWith(`.${domain}`);
}

export function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.localhost')) return true;
  const ipType = net.isIP(host);
  if (ipType === 4) {
    const parts = host.split('.').map((n) => Number(n));
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true;
    return false;
  }
  if (ipType === 6) {
    if (host === '::1' || host === '::') return true;
    if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) return true;
    if (host.startsWith('::ffff:')) {
      const v4 = host.slice(7);
      if (net.isIP(v4) === 4) return isPrivateHost(v4);
    }
    return false;
  }
  return false;
}

export function extractUrls(text) {
  const source = String(text || '');
  const found = [];
  const add = (raw, index) => {
    let candidate = raw.trim().replace(/[)\]}>.,;!?،؛"'`]+$/g, '');
    if (!candidate) return;
    candidate = candidate.replace(/^[<(\[]+/, '');
    if (!/^https?:\/\//i.test(candidate)) candidate = `https://${candidate}`;
    try {
      const u = new URL(candidate);
      if (!/^https?:$/.test(u.protocol)) return;
      found.push({ url: u.toString(), index: Number.isFinite(index) ? index : found.length });
    } catch {
      /* ignore malformed */
    }
  };

  const withScheme = source.matchAll(/https?:\/\/[^\s<>"'`]+/gi);
  for (const m of withScheme) add(m[0], m.index);

  const bareRe =
    /(?:^|[\s(])((?:www\.|m\.|vm\.|vt\.)?(?:youtube\.com|youtu\.be|tiktok\.com|instagram\.com|instagr\.am|facebook\.com|fb\.watch|fb\.me|pinterest\.[a-z.]+|pin\.it|snapchat\.com|x\.com|twitter\.com|t\.co)\/[^\s<>"'`]+)/gi;
  const bare = source.matchAll(bareRe);
  for (const m of bare) {
    const captured = m[1];
    if (!/^https?:\/\//i.test(captured)) add(captured, m.index + m[0].indexOf(captured));
  }

  found.sort((a, b) => a.index - b.index);
  const unique = [];
  const seen = new Set();
  for (const { url } of found) {
    if (seen.has(url)) continue;
    seen.add(url);
    unique.push(url);
    if (unique.length >= 10) break;
  }
  return unique;
}

export function detectPlatform(urlStr) {
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    return 'generic';
  }
  const host = u.hostname.toLowerCase();
  if (host === 'youtu.be' || hostMatches(host, 'youtube.com') || hostMatches(host, 'youtube-nocookie.com')) return 'youtube';
  if (hostMatches(host, 'tiktok.com') || hostMatches(host, 'tiktokv.com')) return 'tiktok';
  if (hostMatches(host, 'instagram.com') || host === 'instagr.am' || host === 'ig.me') return 'instagram';
  if (hostMatches(host, 'facebook.com') || host === 'fb.watch' || host === 'fb.me' || host === 'fb.com') return 'facebook';
  if (host === 'pin.it' || /(^|\.)pinterest\.[a-z.]+$/.test(host)) return 'pinterest';
  if (hostMatches(host, 'snapchat.com') || host === 't.snapchat.com') return 'snapchat';
  if (
    hostMatches(host, 'twitter.com') ||
    hostMatches(host, 'x.com') ||
    host === 't.co' ||
    ['fxtwitter.com', 'vxtwitter.com', 'fixupx.com', 'fixvx.com'].includes(host)
  ) {
    return 'twitter';
  }
  return 'generic';
}

export function needsResolution(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const path = u.pathname;
  if (['t.co', 'pin.it', 'vm.tiktok.com', 'vt.tiktok.com', 'fb.me', 't.snapchat.com', 'story.snapchat.com'].includes(host)) return true;
  if (hostMatches(host, 'tiktok.com') && path.startsWith('/t/')) return true;
  if (hostMatches(host, 'instagram.com') && path.startsWith('/share/')) return true;
  if (hostMatches(host, 'facebook.com') && path.startsWith('/share/')) return true;
  if (hostMatches(host, 'snapchat.com') && path.startsWith('/t/')) return true;
  return false;
}

/**
 * Follows redirects for known short/share links only (t.co, pin.it, vm.tiktok.com,
 * instagram.com/share/..., facebook.com/share/..., fb.me, snapchat.com/t/...).
 * Any failure or unsafe target silently falls back to the original URL.
 */
export async function resolveShareUrl(rawUrl, { timeoutMs = 6500, maxHops = 5 } = {}) {
  let current = rawUrl;
  try {
    const parsed = new URL(current);
    if (!/^https?:$/.test(parsed.protocol) || isPrivateHost(parsed.hostname)) return rawUrl;
  } catch {
    return rawUrl;
  }

  if (!needsResolution(current)) return rawUrl;

  for (let hop = 0; hop < maxHops; hop += 1) {
    let nextUrl = null;
    try {
      const res = await fetch(current, {
        method: 'GET',
        redirect: 'manual',
        headers: { 'user-agent': DESKTOP_UA, accept: 'text/html,*/*' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      const location = res.headers.get('location');
      try {
        await res.body?.cancel?.();
      } catch {
        /* ignore */
      }
      if (!location || res.status < 300 || res.status >= 400) break;
      nextUrl = new URL(location, current).toString();
      const nextParsed = new URL(nextUrl);
      if (!/^https?:$/.test(nextParsed.protocol) || isPrivateHost(nextParsed.hostname)) break;
    } catch {
      break;
    }
    current = nextUrl;
  }
  return current;
}

function normalizePath(pathname) {
  let p = String(pathname || '/').replace(/\/{2,}/g, '/');
  if (p.length > 1) p = p.replace(/\/+$/, '');
  return p === '/' ? '' : p;
}

function getYoutubeVideoId(host, u) {
  if (hostMatches(host, 'youtu.be')) {
    const id = u.pathname.split('/').filter(Boolean)[0];
    return id && /^[\w-]{6,20}$/.test(id) ? id : null;
  }
  if (hostMatches(host, 'youtube.com') || hostMatches(host, 'youtube-nocookie.com')) {
    if (u.pathname === '/watch') {
      const v = u.searchParams.get('v');
      return v && /^[\w-]{6,20}$/.test(v) ? v : null;
    }
    const m = u.pathname.match(/^\/(?:shorts|live|embed|v)\/([\w-]{6,20})/);
    return m ? m[1] : null;
  }
  return null;
}

export function canonicalizeUrl(rawUrl) {
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  if (!/^https?:$/.test(u.protocol)) return null;
  if (u.username || u.password) return null;

  let host = u.hostname.toLowerCase().replace(/^www\./, '');
  if (/^(?:m|mobile|music|web)\.youtube\.com$/.test(host) || host === 'youtube-nocookie.com') host = 'youtube.com';
  if (/^(?:m|mobile|web)\.facebook\.com$/.test(host) || host === 'fb.com') host = 'facebook.com';
  if (host === 'm.instagram.com' || host === 'instagr.am') host = 'instagram.com';
  if (/^(?:m|mobile)\.twitter\.com$/.test(host) || ['fxtwitter.com', 'vxtwitter.com', 'fixupx.com', 'fixvx.com'].includes(host)) host = 'x.com';
  if (host === 'm.tiktok.com') host = 'tiktok.com';

  const platform = detectPlatform(rawUrl);
  const cleanPath = normalizePath(u.pathname);

  switch (platform) {
    case 'youtube': {
      const id = getYoutubeVideoId(host, u);
      if (id) return `https://www.youtube.com/watch?v=${id}`;
      return `https://www.youtube.com${cleanPath}`;
    }
    case 'twitter': {
      if (host === 't.co') return `https://t.co${cleanPath}`;
      let m = u.pathname.match(/^\/([A-Za-z0-9_]{1,30})\/status(?:es)?\/(\d+)/);
      if (m) return `https://x.com/${m[1]}/status/${m[2]}`;
      m = u.pathname.match(/^\/i\/status\/(\d+)/);
      if (m) return `https://x.com/i/status/${m[1]}`;
      return `https://x.com${cleanPath}`;
    }
    case 'tiktok': {
      if (['vm.tiktok.com', 'vt.tiktok.com'].includes(host)) return `https://${host}${cleanPath}`;
      return `https://www.tiktok.com${cleanPath}`;
    }
    case 'instagram': {
      const p = cleanPath.replace(/^\/reels\//, '/reel/');
      return `https://www.instagram.com${p}`;
    }
    case 'facebook': {
      if (host === 'fb.watch' || host === 'fb.me') return `https://${host}${cleanPath}`;
      if (cleanPath === '/watch') {
        const v = u.searchParams.get('v');
        if (v) return `https://www.facebook.com/watch/?v=${encodeURIComponent(v)}`;
      }
      return `https://www.facebook.com${cleanPath}`;
    }
    case 'pinterest': {
      if (host === 'pin.it') return `https://pin.it${cleanPath}`;
      const m = u.pathname.match(/^\/pin\/(\d+)/);
      if (m) return `https://www.pinterest.com/pin/${m[1]}/`;
      return `https://www.pinterest.com${cleanPath}`;
    }
    case 'snapchat': {
      if (host === 't.snapchat.com') return `https://t.snapchat.com${cleanPath}`;
      if (host === 'story.snapchat.com') return `https://story.snapchat.com${cleanPath}`;
      return `https://www.snapchat.com${cleanPath}`;
    }
    default: {
      const params = [...u.searchParams.entries()]
        .filter(([k]) => !TRACKING_PARAMS.has(k.toLowerCase()))
        .sort(([a], [b]) => a.localeCompare(b));
      const qs = params.length ? `?${new URLSearchParams(params).toString()}` : '';
      return `https://${host}${cleanPath}${qs}`;
    }
  }
}

export function classifyKind(platform, urlStr) {
  let u;
  try {
    u = new URL(urlStr);
  } catch {
    return { kind: 'unsupported' };
  }
  const host = u.hostname.toLowerCase().replace(/^www\./, '');
  const p = u.pathname;

  switch (platform) {
    case 'youtube': {
      if (getYoutubeVideoId(host, u)) return { kind: 'post' };
      if (/^\/(playlist|@|channel\/|c\/|user\/|results|feed|hashtag)/.test(p) || p === '' || p === '/') {
        return { kind: 'profile', reason: 'playlist_or_channel' };
      }
      return { kind: 'unsupported' };
    }
    case 'tiktok': {
      if (/(\/@[^/]+\/(video|photo)\/\d+)|(\/(video|photo)\/\d+)|(^\/t\/[A-Za-z0-9]+)/.test(p)) return { kind: 'post' };
      if (['vm.tiktok.com', 'vt.tiktok.com'].includes(host)) return { kind: 'post' };
      return { kind: 'profile', reason: 'tiktok_profile' };
    }
    case 'instagram': {
      if (/^\/(p|reel|reels|tv|share|stories)\/[^/]+/.test(p)) return { kind: 'post' };
      if (/^\/[^/]+\/(p|reel|reels)\/[^/]+/.test(p)) return { kind: 'post' };
      return { kind: 'profile', reason: 'instagram_profile' };
    }
    case 'facebook': {
      if (
        host === 'fb.watch' ||
        /^\/(watch|reel|reels|videos?|share|photo|story\.php|permalink\.php|groups\/[^/]+\/(posts|permalink)\/)/.test(p) ||
        /^\/[^/]+\/videos\//.test(p) ||
        (p === '/' && u.searchParams.get('v')) ||
        (p === '/watch/' && u.searchParams.get('v'))
      ) {
        return { kind: 'post' };
      }
      return { kind: 'profile', reason: 'facebook_profile' };
    }
    case 'pinterest': {
      if (host === 'pin.it' || /^\/pin\/[^/]+/.test(p)) return { kind: 'post' };
      return { kind: 'profile', reason: 'pinterest_board' };
    }
    case 'snapchat': {
      if (host === 't.snapchat.com' || host === 'story.snapchat.com') return { kind: 'post' };
      if (/^\/(spotlight|stories|story|highlight|t)(\/|$)/.test(p)) return { kind: 'post' };
      // Creator-scoped content: /@user/spotlight/ID, /@user/highlight/ID, /@user/stories, /@user/<snapId>
      if (/^\/@[^/]+\/.+/.test(p)) return { kind: 'post' };
      // Shared story links may surface as /add/user/<snapId> after redirects.
      if (/^\/add\/[^/]+\/.+/.test(p)) return { kind: 'post' };
      return { kind: 'profile', reason: 'snapchat_profile' };
    }
    case 'twitter': {
      if (host === 't.co' || /^\/[^/]+\/status(?:es)?\/\d+/.test(p) || /^\/i\/status\/\d+/.test(p)) return { kind: 'post' };
      return { kind: 'profile', reason: 'twitter_profile' };
    }
    default: {
      if (p === '' || p === '/') return { kind: 'profile', reason: 'homepage' };
      return { kind: 'post' };
    }
  }
}

/**
 * Synchronous analysis for non-shortened links. For short/share links call
 * resolveShareUrl() first. Pass a language code to localize error messages/platform names.
 */
export function analyzeLink(rawUrl, lang = undefined) {
  const L = normalizeLanguage(lang) || defaultLanguage();
  const fail = (code) => ({ ok: false, code, message: t(L, `errors.${code}`) });
  let u;
  try {
    u = new URL(rawUrl);
  } catch {
    return fail('INVALID_URL');
  }
  if (!/^https?:$/.test(u.protocol) || u.username || u.password || isPrivateHost(u.hostname)) {
    return fail('INVALID_URL');
  }
  if (u.port && !['80', '443'].includes(u.port)) {
    return fail('INVALID_URL');
  }
  const platform = detectPlatform(rawUrl);
  const canonicalUrl = canonicalizeUrl(rawUrl);
  if (!canonicalUrl) return fail('INVALID_URL');
  const { kind } = classifyKind(platform, canonicalUrl);
  if (kind === 'profile') {
    const result = fail('PROFILE_LINK');
    if (platform === 'snapchat') result.hint = t(L, 'link.snapchat_profile_hint');
    return result;
  }
  if (kind !== 'post') return fail('UNSUPPORTED_LINK');
  return {
    ok: true,
    platform,
    platformName: t(L, `platforms.${PLATFORMS[platform] ? platform : 'generic'}`),
    canonicalUrl,
    kind: 'post',
    rawUrl,
  };
}

export function platformDisplayName(lang, platform) {
  const L = normalizeLanguage(lang) || defaultLanguage();
  return t(L, `platforms.${PLATFORMS[platform] ? platform : 'generic'}`);
}

const YTDLP = { engine: 'yt-dlp' };
const YTDLP_FROM_VIDEO = { engine: 'yt-dlp', audioFromVideo: true };
const GALLERY = { engine: 'gallery-dl' };
const GALLERY_AUDIO = { engine: 'gallery-dl', extractAudio: true };
const TIKTOK_PHOTOS = { engine: 'tiktok-photos' };
const SNAPCHAT_WEB = { engine: 'snapchat-web' };
const SNAPCHAT_WEB_AUDIO = { engine: 'snapchat-web', audioFromVideo: true };

/**
 * Ordered engines for a job. First engine is the fast path; later ones are fallbacks.
 */
export function getDownloadPlan(platform, canonicalUrl, mode) {
  let p = '';
  let host = '';
  try {
    const u = new URL(canonicalUrl);
    p = u.pathname;
    host = u.hostname.toLowerCase();
  } catch {
    /* ignore */
  }

  if (mode === 'audio') {
    switch (platform) {
      case 'youtube':
        return [YTDLP];
      case 'tiktok':
        // Photo posts have no video stream; yt-dlp's TikTok extractor only handles /video/<id>,
        // which also exposes the post's background sound track.
        if (/\/photo\//.test(p)) return [{ engine: 'yt-dlp', urlVariant: 'video' }];
        // Download the clip with yt-dlp and convert its audio with ffmpeg (reliable & matches user expectation).
        return [YTDLP_FROM_VIDEO, YTDLP, GALLERY_AUDIO];
      case 'instagram':
        if (/^\/(p|share)\//.test(p)) return [GALLERY_AUDIO, YTDLP_FROM_VIDEO];
        return [YTDLP_FROM_VIDEO, GALLERY_AUDIO];
      case 'pinterest':
        return [GALLERY_AUDIO, YTDLP_FROM_VIDEO];
      case 'snapchat':
        return [SNAPCHAT_WEB_AUDIO, GALLERY_AUDIO];
      case 'twitter':
        return [GALLERY_AUDIO, YTDLP_FROM_VIDEO];
      case 'facebook':
        return [YTDLP, YTDLP_FROM_VIDEO];
      default:
        return [YTDLP, YTDLP_FROM_VIDEO, GALLERY_AUDIO];
    }
  }

  switch (platform) {
    case 'youtube':
      return [YTDLP];
    case 'facebook':
      return [YTDLP];
    case 'tiktok':
      return /\/photo\//.test(p) ? [TIKTOK_PHOTOS, GALLERY] : [YTDLP, GALLERY];
    case 'instagram':
      if (/^\/p\//.test(p)) return [GALLERY, YTDLP];
      if (/^\/(reel|tv)\//.test(p)) return [YTDLP, GALLERY];
      return [GALLERY, YTDLP];
    case 'pinterest':
      return [GALLERY, YTDLP];
    case 'snapchat':
      return [SNAPCHAT_WEB, GALLERY];
    case 'twitter':
      return host === 't.co' ? [YTDLP, GALLERY] : [GALLERY, YTDLP];
    default:
      return [YTDLP, GALLERY];
  }
}

export function buildCacheKey(platform, canonicalUrl, mode, settings) {
  const profile =
    mode === 'audio'
      ? `audio:${settings.audioFormat}:${settings.audioBitrate}`
      : `video:h${settings.maxVideoHeight}`;
  return sha256Hex(`${platform}|${canonicalUrl}|${mode}|${profile}`);
}

export function platformLabel(platform) {
  const info = PLATFORMS[platform] || PLATFORMS.generic;
  return info.name;
}
