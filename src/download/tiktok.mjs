import fsp from 'node:fs/promises';
import path from 'node:path';
import { runProcess } from './runner.mjs';
import { AppError, classifyFailure } from '../core/errors.mjs';

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export function parseTikTokPostUrl(url) {
  try {
    const u = new URL(url);
    const m = u.pathname.match(/^\/@([^/]+)\/(photo|video)\/(\d+)/);
    if (!m) return null;
    return { user: decodeURIComponent(m[1]), type: m[2], id: m[3] };
  } catch {
    return null;
  }
}

/** yt-dlp's TikTok extractor only matches /video/<id>; the same ID exposes the photo post + sound. */
export function tiktokVideoVariantUrl(url) {
  return String(url).replace('/photo/', '/video/');
}

/**
 * Uses yt-dlp's Python TikTok extractor (challenge solver + curl_cffi impersonation) via a
 * bundled helper script to read photo-slideshow image URLs and post metadata.
 */
export async function fetchTikTokPhotoPost({ url, tools, config, signal, timeoutMs = 90_000, logger }) {
  const parsed = parseTikTokPostUrl(url);
  if (!parsed || parsed.type !== 'photo') {
    throw new AppError('UNSUPPORTED_URL', { engine: 'tiktok-photos', raw: 'Not a TikTok photo URL' });
  }
  const python = tools.resolvePython?.();
  if (!python) {
    throw new AppError('TOOL_MISSING', { engine: 'tiktok-photos', raw: 'Python runtime for the TikTok helper is not available' });
  }
  const script = path.join(config.rootDir, 'scripts', 'tiktok_post.py');
  const args = [script, parsed.id, parsed.user];
  const cookieFile = tools.cookieFileFor?.('tiktok');
  if (cookieFile) args.push(cookieFile);

  logger?.debug?.('tiktok helper start', { id: parsed.id, user: parsed.user, python });
  const res = await runProcess({
    command: python,
    args,
    env: tools.childEnv(),
    timeoutMs,
    signal,
    maxTailChars: 131_072,
    label: 'tiktok-helper',
  });

  if (res.spawnError || res.timedOut || res.aborted || res.code !== 0) {
    const raw = `${res.stderrTail || ''}\n${res.stdoutTail || ''}`.trim();
    if (/yt_dlp import failed|No module named/i.test(raw)) {
      throw new AppError('TOOL_MISSING', { engine: 'tiktok-photos', raw: raw.slice(-1500) });
    }
    if (/not a photo post|No images found|status=|usage:/i.test(raw)) {
      throw new AppError('NO_MEDIA', { engine: 'tiktok-photos', raw: raw.slice(-1500) });
    }
    throw classifyFailure({
      engine: 'tiktok-photos',
      stderr: res.stderrTail,
      stdout: res.stdoutTail,
      exitCode: res.code,
      timedOut: res.timedOut,
      spawnError: res.spawnError,
    });
  }

  const lastLine = String(res.stdoutTail || '').trim().split(/\r?\n/).filter(Boolean).pop() || '';
  let data;
  try {
    data = JSON.parse(lastLine);
  } catch {
    throw new AppError('EXTRACTOR_ERROR', { engine: 'tiktok-photos', raw: String(res.stdoutTail || '').slice(-1000) });
  }
  if (!Array.isArray(data.images) || data.images.length === 0) {
    throw new AppError('NO_MEDIA', { engine: 'tiktok-photos', raw: 'No images in helper output' });
  }
  return data;
}

/** Downloads TikTok CDN slide images sequentially into outDir. */
export async function downloadTikTokImages({ imageUrls, outDir, signal, logger }) {
  await fsp.mkdir(outDir, { recursive: true });
  const files = [];
  for (let i = 0; i < imageUrls.length; i += 1) {
    const url = imageUrls[i];
    const timeout = AbortSignal.timeout(45_000);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const res = await fetch(url, {
      headers: {
        'user-agent': DESKTOP_UA,
        referer: 'https://www.tiktok.com/',
        accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      },
      signal: combined,
    }).catch((err) => {
      if (signal?.aborted) throw err;
      throw new AppError('NETWORK', { engine: 'tiktok-photos', raw: `TikTok image ${i + 1} fetch failed: ${err.message}` });
    });
    if (!res.ok) {
      throw new AppError('NETWORK', { engine: 'tiktok-photos', raw: `TikTok image ${i + 1} failed: HTTP ${res.status}` });
    }
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length === 0) {
      throw new AppError('NETWORK', { engine: 'tiktok-photos', raw: `TikTok image ${i + 1} was empty` });
    }
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    const ext = ct.includes('png') ? 'png' : ct.includes('webp') ? 'webp' : 'jpg';
    const file = path.join(outDir, `${String(i + 1).padStart(2, '0')}.${ext}`);
    await fsp.writeFile(file, buf);
    files.push(file);
  }
  logger?.debug?.('tiktok images downloaded', { count: files.length });
  return files;
}
