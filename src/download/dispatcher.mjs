import fsp from 'node:fs/promises';
import path from 'node:path';
import { AppError, classifyFailure } from '../core/errors.mjs';
import { getDownloadPlan } from '../core/platforms.mjs';
import { runYtDlp } from './ytdlp.mjs';
import { runGalleryDl } from './gallerydl.mjs';
import { extractAudioFiles, isVideoExt } from './ffmpeg.mjs';
import { fetchTikTokPhotoPost, downloadTikTokImages, tiktokVideoVariantUrl } from './tiktok.mjs';
import { downloadSnapchatMedia } from './snapchat.mjs';
import { listFilesRecursive, ensureDir, removeDir, fileSize } from '../util/fs.mjs';

const METADATA_EXT = /\.(json|txt|part|ytdl|tmp|temp|log|description)$/i;
const ATTEMPT_TIMEOUT_MS = 10 * 60_000;
const AUDIO_SOURCE_MAX_HEIGHT = 720;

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

/** Chooses the most useful failure for the requested mode (prefers concrete errors over fallback noise). */
export function selectDownloadFailure(failures, mode) {
  if (!Array.isArray(failures) || failures.length === 0) return new AppError('NO_FILES');
  if (mode === 'audio') {
    // When every audio strategy fails because the content is photos-only, say "no audio" clearly.
    const chosen =
      failures.find((f) => f.code === 'NO_AUDIO') ||
      failures.find((f) => f.code === 'NO_MEDIA') ||
      failures.find((f) => !['UNSUPPORTED_URL', 'NO_FILES'].includes(f.code)) ||
      failures[0];
    if (chosen && ['NO_MEDIA', 'NO_FILES'].includes(chosen.code)) {
      return new AppError('NO_AUDIO', { engine: chosen.engine, raw: chosen.raw });
    }
    return chosen;
  }
  return failures.find((f) => !['UNSUPPORTED_URL', 'NO_FILES'].includes(f.code)) || failures[0];
}

/**
 * Executes the platform/mode download plan with:
 *  - engine fallback (yt-dlp / gallery-dl / tiktok-photos)
 *  - audio mode: download a video clip then extract its audio with ffmpeg when needed
 *  - automatic video height ladder when a file exceeds the Telegram size limit
 *  - parallel-safe temp directories + guaranteed cleanup by the caller
 * Also returns `metaFiles` (JSON sidecars) so the worker can read title/description metadata.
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
    const audioTag =
      attempt.engine === 'yt-dlp' ? (mode === 'audio' ? (attempt.audioFromVideo ? 'av' : 'a') : 'v') : '';
    const key = `${attempt.engine}|${audioTag}|${attempt.height ?? ''}|${attempt.extractAudio ? 'ea' : ''}|${attempt.urlVariant || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    attempts.push(attempt);
  };
  for (const p of plan) {
    const isYt = p.engine === 'yt-dlp';
    const audioFromVideo = Boolean(p.audioFromVideo);
    pushAttempt({
      engine: p.engine,
      extractAudio: Boolean(p.extractAudio),
      audioFromVideo,
      urlVariant: p.urlVariant || null,
      height: isYt
        ? mode === 'video'
          ? initialHeight
          : audioFromVideo
            ? Math.min(initialHeight || AUDIO_SOURCE_MAX_HEIGHT, AUDIO_SOURCE_MAX_HEIGHT)
            : undefined
        : undefined,
    });
  }

  let index = 0;
  let lastError = null;
  let sawTooLarge = false;
  const failures = [];

  while (index < attempts.length) {
    const attempt = attempts[index];
    index += 1;
    const modeTag = attempt.engine === 'yt-dlp' ? (mode === 'audio' ? (attempt.audioFromVideo ? 'av' : 'a') : 'v') : '';
    const suffix = `${attempt.engine}${modeTag ? `-${modeTag}` : ''}${attempt.height ? `-h${attempt.height}` : ''}${attempt.extractAudio ? '-audio' : ''}`;
    const attemptDir = path.join(workRoot, `try-${index}-${suffix}`);
    await ensureDir(attemptDir);

    try {
      let files = [];
      let allFiles = [];

      if (attempt.engine === 'yt-dlp') {
        const useVideoForAudio = mode === 'audio' && attempt.audioFromVideo;
        const effectiveMode = useVideoForAudio ? 'video' : mode;
        const sourceUrl =
          attempt.urlVariant === 'video' && job.platform === 'tiktok'
            ? tiktokVideoVariantUrl(job.normalized_url)
            : job.normalized_url;

        const res = await runYtDlp({
          tools,
          config,
          url: sourceUrl,
          platform: job.platform,
          workDir: attemptDir,
          mode: effectiveMode,
          height: attempt.height,
          settings,
          signal,
          timeoutMs: ATTEMPT_TIMEOUT_MS,
          onProgress,
          logger,
        });
        allFiles = await listFilesRecursive(attemptDir);
        files = collectMediaFiles(allFiles);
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
        if (useVideoForAudio) {
          const videos = files.filter(isVideoExt);
          if (videos.length === 0) {
            throw new AppError('NO_AUDIO', { engine: 'yt-dlp', raw: 'No video stream found to extract audio from' });
          }
          files = await extractAudioFiles({
            inputs: videos,
            outDir: path.join(attemptDir, '_audio'),
            format: settings.audioFormat,
            bitrate: settings.audioBitrate,
            tools,
            signal,
          });
        }
      } else if (attempt.engine === 'gallery-dl') {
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
        allFiles = await listFilesRecursive(attemptDir);
        files = collectMediaFiles(allFiles);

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
      } else if (attempt.engine === 'snapchat-web') {
        const useAudioFromVideo = mode === 'audio' && attempt.audioFromVideo;
        const snap = await downloadSnapchatMedia({
          url: job.normalized_url,
          outDir: attemptDir,
          tools,
          signal,
          logger,
          audioOnly: useAudioFromVideo,
          maxBytes,
          timeoutMs: 30_000,
        });
        await fsp.writeFile(
          path.join(attemptDir, 'snapchat.info.json'),
          JSON.stringify({
            title: snap.info.title || null,
            description: snap.info.description || null,
            uploader: snap.info.uploader || null,
          }),
          'utf8',
        );
        allFiles = await listFilesRecursive(attemptDir);
        files = collectMediaFiles(allFiles);
        if (files.length === 0) {
          throw new AppError(useAudioFromVideo ? 'NO_AUDIO' : 'NO_MEDIA', {
            engine: 'snapchat-web',
            raw: 'Snapchat page produced no downloadable media',
          });
        }
        if (useAudioFromVideo) {
          const videos = files.filter(isVideoExt);
          if (videos.length === 0) {
            throw new AppError('NO_AUDIO', { engine: 'snapchat-web', raw: 'No video stream found to extract audio from' });
          }
          files = await extractAudioFiles({
            inputs: videos,
            outDir: path.join(attemptDir, '_audio'),
            format: settings.audioFormat,
            bitrate: settings.audioBitrate,
            tools,
            signal,
          });
        }
      } else if (attempt.engine === 'tiktok-photos') {
        const post = await fetchTikTokPhotoPost({
          url: job.normalized_url,
          tools,
          config,
          signal,
          timeoutMs: ATTEMPT_TIMEOUT_MS,
          logger,
        });
        const imageUrls = post.images.slice(0, maxItems);
        const downloaded = await downloadTikTokImages({ imageUrls, outDir: attemptDir, signal, logger });
        await fsp.writeFile(
          path.join(attemptDir, 'tiktok.info.json'),
          JSON.stringify({
            title: post.title || null,
            description: post.description || post.title || null,
            uploader: post.uploader || null,
          }),
          'utf8',
        );
        files = downloaded;
        allFiles = await listFilesRecursive(attemptDir);
      } else {
        throw new AppError('INTERNAL', { raw: `Unknown engine: ${attempt.engine}` });
      }

      const metaFiles = allFiles.filter((f) => String(f).toLowerCase().endsWith('.json'));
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
        metaFiles,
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
      failures.push(appErr);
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
  if (failures.length === 0) throw new AppError('NO_FILES');
  // Prefer the primary/meaningful failure over unhelpful fallback errors like "Unsupported URL".
  const attemptsSummary = failures.map((f) => ({
    engine: f.engine || null,
    code: f.code,
    raw: String(f.raw || '').slice(-400),
  }));
  const chosen = selectDownloadFailure(failures, mode);
  chosen.attempts = attemptsSummary;
  throw chosen;
}
