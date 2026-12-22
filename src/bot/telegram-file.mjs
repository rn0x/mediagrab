import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Reads a Telegram file (e.g. a cookie document uploaded by an admin) regardless of
 * whether the bot talks to the cloud Bot API or a local Bot API server (`--local`).
 *
 * Resolution order:
 *  1. Absolute local path returned by a local Bot API server - only readable when the
 *     server's data volume (e.g. /var/lib/telegram-bot-api) is mounted into the container.
 *  2. Relative file_path served over HTTP by the configured API root.
 *  3. Cloud fallback: resolve a fresh relative path via https://api.telegram.org/bot<token>/getFile
 *     and download it from https://api.telegram.org/file/bot<token>/<path>.
 *
 * Never put the bot token or file URLs in error messages/logs.
 */
export async function downloadTelegramFile({ fileId, filePath, config, maxBytes = 2 * 1024 * 1024, fetchImpl = fetch }) {
  const tooLarge = () => Object.assign(new Error('file too large'), { code: 'TOO_LARGE' });
  const unavailable = () => Object.assign(new Error('telegram file unavailable'), { code: 'UNAVAILABLE' });

  const readLocal = async (absPath) => {
    const st = await fsp.stat(absPath);
    if (!st.isFile()) return null;
    if (st.size > maxBytes) throw tooLarge();
    return fsp.readFile(absPath);
  };

  const readRemote = async (url) => {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
    if (!res.ok) return { ok: false, status: res.status };
    const declared = Number(res.headers?.get?.('content-length') || 0);
    if (declared > maxBytes) throw tooLarge();
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > maxBytes) throw tooLarge();
    return { ok: true, buffer: buf };
  };

  const isLocalPath = typeof filePath === 'string' && (filePath.startsWith('file://') || path.isAbsolute(filePath));

  // 1) Local Bot API server: absolute filesystem path (mounted read-only data volume, or file:// URI)
  if (isLocalPath) {
    const absPath = filePath.startsWith('file://') ? fileURLToPath(filePath) : filePath;
    try {
      const buf = await readLocal(absPath);
      if (buf) return buf;
    } catch (err) {
      if (err.code === 'TOO_LARGE') throw err;
      // ENOENT/EACCES: fall through to HTTP/cloud fallbacks
    }
  }

  const rawBase = (config.telegramApiRoot || 'https://api.telegram.org').replace(/\/+$/, '');
  const token = config.botToken;
  const isCloud = rawBase === 'https://api.telegram.org';

  // 2) Relative file_path from the configured API root (cloud API or local server in HTTP mode)
  if (typeof filePath === 'string' && filePath && !isLocalPath) {
    try {
      const attempt = await readRemote(`${rawBase}/file/bot${token}/${filePath}`);
      if (attempt.ok) return attempt.buffer;
    } catch (err) {
      if (err.code === 'TOO_LARGE') throw err;
    }
  }

  // 3) Cloud fallback (helps when a local Bot API volume is not mounted and its file_path is absolute)
  if (!isCloud) {
    try {
      const metaRes = await fetchImpl(`https://api.telegram.org/bot${token}/getFile?file_id=${encodeURIComponent(fileId)}`, {
        signal: AbortSignal.timeout(30_000),
      });
      const meta = await metaRes.json();
      if (meta?.ok && meta.result?.file_path) {
        if (Number(meta.result.file_size || 0) > maxBytes) throw tooLarge();
        const download = await readRemote(`https://api.telegram.org/file/bot${token}/${meta.result.file_path}`);
        if (download.ok) return download.buffer;
      }
    } catch (err) {
      if (err.code === 'TOO_LARGE') throw err;
    }
  }

  throw unavailable();
}
