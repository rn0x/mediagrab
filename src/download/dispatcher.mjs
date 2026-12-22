import path from 'node:path';
import { AppError, classifyFailure } from '../core/errors.mjs';
import { getDownloadPlan } from '../core/platforms.mjs';
import { runYtDlp } from './ytdlp.mjs';
import { runGalleryDl } from './gallerydl.mjs';
import { extractAudioFiles, isVideoExt } from './ffmpeg.mjs';
import { listFilesRecursive, ensureDir, removeDir, fileSize } from '../util/fs.mjs';

const METADATA_EXT = /\.(json|txt|part|ytdl|tmp|temp|log|description)$/i;
const ATTEMPT_TIMEOUT_MS = 10 * 60_000;

export function collectMediaFiles(files) {
  const filtered = files.filter((file) => {
    const base = path.basename(file);
    if (base.startsWith('.')) return false;
    if (METADATA_EXT.test(base)) return false;
    return true;
  });
  return filtered.sort((a, b) => a.localeCompare(b, 'en', { numeric: true, sensitivity: 'base' }));
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;
  const reason = signal.reason;
  if (reason instanceof AppError) throw reason;
  const err = new AppError('INTERNAL', { raw: reason?.message || 'Aborted' });
  err.shutdown = reason?.code === 'SHUTDOWN';
  err.canceled = reason?.code === 'CANCELED';
  throw err;
}

/**
 * Executes the platform/mode download plan with:
 *  - engine fallback (yt-dlp <-> gallery-dl)
 *  - automatic video height ladder when a file exceeds the Telegram size limit
 *  - parallel-safe temp directories + guaranteed cleanup by the caller
 */
export async function downloadMedia({ job, settings, tools, config, workRoot, signal, onProgress, logger }) {
  const mode = job.mode;
  const initialHeight = Math.max(0, Number(settings.maxVideoHeight) || 1080);
  const maxItems = Math.max(1, Number(settings.maxAlbumItems) || 20);
  const maxMb = Number(settings.maxFileSizeMb) > 0 ? Number(settings.maxFileSizeMb) : config.autoMaxFileSizeMb;
  const maxBytes = maxMb * 1024 * 1024;
  const plan = getDownloadPlan(job.platform, job.normalized_url, mode);

  const attempts = [];
  const seen = new Set();
  const pushAttempt = (attempt) => {
    const key = `${attempt.engine}|${attempt.height ?? ''}|${attempt.extractAudio ? 'a' : ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    attempts.push(attempt);
  };
  for (const p of plan) {
    pushAttempt({
      engine: p.engine,
      extractAudio: Boolean(p.extractAudio),
      height: p.engine === 'yt-dlp' && mode === 'video' ? initialHeight : undefined,
    });
  }

  let index = 0;
  let lastError = null;
  let sawTooLarge = false;

  while (index < attempts.length) {
    const attempt = attempts[index];
    index += 1;
    const suffix = `${attempt.engine}${attempt.height ? `-h${attempt.height}` : ''}${attempt.extractAudio ? '-audio' : ''}`;
    const attemptDir = path.join(workRoot, `try-${index}-${suffix}`);
    await ensureDir(attemptDir);

    try {
      let files = [];

      if (attempt.engine === 'yt-dlp') {
        const res = await runYtDlp({
          tools,
          config,
          url: job.normalized_url,
          platform: job.platform,
          workDir: attemptDir,
          mode,
          height: attempt.height,
          settings,
          signal,
          timeoutMs: ATTEMPT_TIMEOUT_MS,
          onProgress,
          logger,
        });
        files = collectMediaFiles(await listFilesRecursive(attemptDir));
        if (files.length === 0) {
          if (res.aborted) throwIfAborted(signal);
          throw classifyFailure({
            engine: 'yt-dlp',
            stderr: res.stderrTail,
            stdout: res.stdoutTail,
            exitCode: res.timedOut || res.spawnError ? null : res.code,
            timedOut: res.timedOut,
            spawnError: res.spawnError,
          });
        }
      } else {
        const res = await runGalleryDl({
          tools,
          config,
          url: job.normalized_url,
          platform: job.platform,
          workDir: attemptDir,
          settings,
          signal,
          timeoutMs: ATTEMPT_TIMEOUT_MS,
          extractAudio: Boolean(attempt.extractAudio),
          maxItems,
          logger,
        });
        files = collectMediaFiles(await listFilesRecursive(attemptDir));

        if (attempt.extractAudio) {
          if (res.aborted) throwIfAborted(signal);
          const videos = files.filter(isVideoExt);
          if (videos.length === 0) {
            if (files.length === 0 && res.code !== 0) {
              const err = classifyFailure({
                engine: 'gallery-dl',
                stderr: res.stderrTail,
                stdout: res.stdoutTail,
                exitCode: res.code,
                timedOut: res.timedOut,
                spawnError: res.spawnError,
              });
              if (err.code === 'NO_FILES') throw new AppError('NO_AUDIO', { engine: 'gallery-dl', raw: res.stderrTail });
              throw err;
            }
            throw new AppError('NO_AUDIO', { engine: 'gallery-dl', raw: res.stderrTail });
          }
          files = await extractAudioFiles({
            inputs: videos,
            outDir: path.join(attemptDir, '_audio'),
            format: settings.audioFormat,
            bitrate: settings.audioBitrate,
            tools,
            signal,
          });
        } else if (files.length === 0) {
          if (res.aborted) throwIfAborted(signal);
          throw classifyFailure({
            engine: 'gallery-dl',
            stderr: res.stderrTail,
            stdout: res.stdoutTail,
            exitCode: res.timedOut || res.spawnError ? null : res.code,
            timedOut: res.timedOut,
            spawnError: res.spawnError,
          });
        }
      }

      if (files.length === 0) throw new AppError('NO_FILES', { engine: attempt.engine });
      if (files.length > maxItems) files = files.slice(0, maxItems);

      let totalBytes = 0;
      for (const file of files) totalBytes += await fileSize(file);

      if (totalBytes > maxBytes) {
        sawTooLarge = true;
        logger?.info?.('attempt exceeded max file size', {
          jobId: job.id,
          engine: attempt.engine,
          height: attempt.height ?? null,
          totalBytes,
          maxBytes,
        });
        await removeDir(attemptDir).catch(() => {});
        if (mode === 'video') {
          const ladder = [720, 480, 360];
          if (attempt.engine === 'yt-dlp' && attempt.height) {
            for (const h of ladder) if (h < attempt.height) pushAttempt({ engine: 'yt-dlp', height: h });
          } else if (attempt.engine === 'gallery-dl') {
            for (const h of ladder) pushAttempt({ engine: 'yt-dlp', height: h });
          }
        }
        continue;
      }

      return {
        engine: attempt.engine,
        engineTag: suffix,
        files,
        totalBytes,
        attemptDir,
        attemptsTried: index,
      };
    } catch (err) {
      if (signal?.aborted) throwIfAborted(signal);
      const appErr =
        err instanceof AppError ? err : new AppError('INTERNAL', { raw: err?.stack || err?.message || String(err), cause: err });
      appErr.engine = appErr.engine || attempt.engine;
      lastError = appErr;
      logger?.warn?.('download attempt failed', {
        jobId: job.id,
        engine: attempt.engine,
        height: attempt.height ?? null,
        code: appErr.code,
      });
      await removeDir(attemptDir).catch(() => {});
    }
  }

  if (sawTooLarge) throw new AppError('FILE_TOO_LARGE', { raw: lastError?.raw || '' });
  throw lastError || new AppError('NO_FILES');
}
