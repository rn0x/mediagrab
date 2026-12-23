import path from 'node:path';
import fsp from 'node:fs/promises';
import { PLATFORMS } from '../core/platforms.mjs';
import { AppError, appErrorFrom, userMessageFor } from '../core/errors.mjs';
import { createPendingRequest } from '../core/requests.mjs';
import { setUserBlocked, getUser, getUserLanguage } from '../core/users.mjs';
import { downloadMedia } from '../download/dispatcher.mjs';
import { extractAudioFiles } from '../download/ffmpeg.mjs';
import {
  readMetadata,
  prepareMedia,
  buildCaption,
  buildDescriptionMessage,
  normalizePostMeta,
  sendDescriptionMessage,
  sendPrepared,
  sendCached,
  buildCacheItems,
  mergeCacheFileIds,
  CacheUnavailableError,
  editMessageSafe,
  callTelegram,
  describeTelegramError,
  isUserBlockedError,
  isInvalidFileIdError,
} from '../download/deliver.mjs';
import { ensureDir, removeDir, moveFile, fileSize } from '../util/fs.mjs';
import { escapeHtml, formatBytes, formatDuration, formatMs, progressBar, truncate } from '../util/format.mjs';
import { logger as rootLogger } from '../logger.mjs';
import { t, normalizeLanguage, defaultLanguage } from '../i18n/index.mjs';

const JOB_TIMEOUT_MS = 15 * 60_000;

export function countKinds(items) {
  const counts = { videos: 0, photos: 0, audios: 0 };
  for (const item of items) {
    if (item.kind === 'video') counts.videos += 1;
    else if (item.kind === 'photo') counts.photos += 1;
    else if (item.kind === 'audio') counts.audios += 1;
  }
  return counts;
}

/**
 * Retry cooldown before re-queuing a failed job.
 * Platform rate limits (HTTP 429) last for minutes, so retrying within seconds
 * only hits the same throttle window; give them a much longer backoff.
 */
export function retryDelayMs(code, attempts) {
  const n = Math.max(1, Number(attempts) || 1);
  if (code === 'RATE_LIMITED') {
    return Math.min(10 * 60_000, 60_000 * 2 ** (n - 1));
  }
  return Math.min(60_000, 5000 * 2 ** (n - 1));
}

export function deriveMediaType(items) {
  if (!items || items.length === 0) return 'document';
  if (items.length === 1) return items[0].kind;
  const kinds = new Set(items.map((i) => i.kind));
  if (kinds.size === 1) {
    const k = items[0].kind;
    if (k === 'photo') return 'photos';
    if (k === 'video') return 'videos';
    if (k === 'audio') return 'audios';
    return k;
  }
  return 'mixed';
}

/**
 * Whether prepared items contain downloadable audio.
 * true/false when known, null when video items exist but probing couldn't confirm audio.
 */
export function audioAvailability(items, counts = countKinds(items || [])) {
  if (counts.audios > 0) return true;
  let sawVideo = false;
  let known = false;
  let anyAudio = false;
  for (const item of items || []) {
    if (item?.kind !== 'video') continue;
    sawVideo = true;
    if (item.audioCodec !== undefined) {
      known = true;
      if (item.audioCodec) anyAudio = true;
    }
  }
  if (!sawVideo) return false;
  if (known) return anyAudio;
  return null;
}

export class WorkerService {
  constructor({ db, bot, queue, cache, tools, settings, stats, config, notifier, logger = rootLogger }) {
    this.db = db;
    this.bot = bot;
    this.queue = queue;
    this.cache = cache;
    this.tools = tools;
    this.settings = settings;
    this.stats = stats;
    this.config = config;
    this.notifier = notifier;
    this.log = logger.child ? logger.child('worker') : logger;
    this.filesDir = cache.filesDir;
    this.running = false;
    this.shuttingDown = false;
    this.active = new Map();
    this.loopPromise = null;
  }

  start() {
    if (this.running) return;
    this.running = true;
    this.shuttingDown = false;
    const recovered = this.queue.recover();
    if (recovered.requeuedProcessing > 0 || recovered.promotedWaiting > 0) {
      this.log.warn('recovered unfinished jobs after restart', recovered);
    }
    this.loopPromise = this._loop();
    this.queue.notify();
  }

  async stop({ timeoutMs = 12_000 } = {}) {
    this.shuttingDown = true;
    this.running = false;
    for (const controller of this.active.values()) {
      try {
        controller.abort(Object.assign(new Error('shutdown'), { code: 'SHUTDOWN' }));
      } catch {
        /* ignore */
      }
    }
    this.queue.notify();
    const started = Date.now();
    while (this.active.size > 0 && Date.now() - started < timeoutMs) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    if (this.loopPromise) {
      await Promise.race([this.loopPromise, new Promise((resolve) => setTimeout(resolve, 1500))]).catch(() => {});
    }
  }

  async _loop() {
    while (this.running) {
      try {
        const maxConcurrent = Math.max(1, Number(this.settings.get('maxConcurrentJobs')) || 2);
        while (this.running && this.active.size < maxConcurrent) {
          const job = this.queue.claimNext();
          if (!job) break;
          this._startJob(job);
        }
        if (!this.running) break;
        await this.queue.waitForWork(600);
      } catch (err) {
        this.log.error('worker loop error', { error: err.message });
        await new Promise((resolve) => setTimeout(resolve, 1000));
      }
    }
  }

  _startJob(job) {
    const controller = new AbortController();
    this.active.set(job.id, controller);
    const timer = setTimeout(() => {
      const timeoutErr = new AppError('TIMEOUT', { raw: `job exceeded ${JOB_TIMEOUT_MS}ms` });
      controller.abort(timeoutErr);
    }, JOB_TIMEOUT_MS);
    timer.unref?.();

    this._processJob(job, controller.signal)
      .catch((err) => {
        this.log.error('unhandled processJob error', { jobId: job.id, error: err?.stack || err?.message || String(err) });
      })
      .finally(() => {
        clearTimeout(timer);
        this.active.delete(job.id);
        this.queue.notify();
      });
  }

  _lang(job) {
    try {
      return normalizeLanguage(getUserLanguage(this.db, job.user_id, this.settings)) || defaultLanguage();
    } catch {
      return defaultLanguage();
    }
  }

  _jobLine(lang, jobId) {
    return t(lang, 'common.job_line', { jobId });
  }

  _platformInfo(lang, platform) {
    const key = PLATFORMS[platform] ? platform : 'generic';
    return { name: t(lang, `platforms.${key}`) };
  }

  _queuedText(job, lang) {
    const info = this._platformInfo(lang, job.platform);
    const modeText = t(lang, job.mode === 'audio' ? 'mode.audio' : 'mode.video');
    return [t(lang, 'job.preparing_title'), `${escapeHtml(info.name)} • ${modeText}`, this._jobLine(lang, job.id)].join('\n');
  }

  _toggleKeyboard(job, { hasVideo, hasAudio = null, mode, lang }) {
    let targetMode = null;
    let label = null;
    if (mode === 'video' && hasVideo && hasAudio !== false) {
      targetMode = 'audio';
      label = t(lang, 'buttons.toggle_audio');
    } else if (mode === 'audio') {
      targetMode = 'video';
      label = t(lang, 'buttons.toggle_video');
    }
    if (!targetMode) return null;
    const requestId = createPendingRequest(this.db, {
      userId: job.user_id,
      chatId: job.chat_id,
      url: job.url,
      normalizedUrl: job.normalized_url,
      platform: job.platform,
      mediaKind: 'video',
      hasAudio: hasAudio === true ? true : hasAudio === false ? false : null,
      itemCount: 1,
      ttlMs: 60 * 60_000,
    });
    return {
      requestId,
      markup: { inline_keyboard: [[{ text: label, callback_data: `go:${requestId}:${targetMode}` }]] },
    };
  }

  async _processJob(job, signal) {
    const startedAt = Date.now();
    let workRoot = null;
    const settings = this.settings.all();
    const lang = this._lang(job);
    const platformInfo = this._platformInfo(lang, job.platform);
    const jobLine = this._jobLine(lang, job.id);
    const edit = (text, extra = {}) => editMessageSafe(this.bot, job.chat_id, job.status_message_id, text, extra);

    try {
      if (job.attempts > job.max_attempts) {
        await this._failJob(job, new AppError('MAX_ATTEMPTS', { raw: `attempts=${job.attempts}` }), { notifyAdmin: true });
        return;
      }

      // 1) Cache fast-path
      const cached = this.cache.get(job.cache_key);
      if (cached) {
        const served = await this._serveFromCache(job, cached, lang);
        if (served) return;
      }

      // 2) Download with fallbacks
      await edit(this._queuedText(job, lang), { reply_markup: { inline_keyboard: [] } });
      workRoot = path.join(this.config.workDir, `job-${job.id}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      await ensureDir(workRoot);

      let lastProgressEdit = 0;
      const onProgress = (p) => {
        const now = Date.now();
        if (now - lastProgressEdit < 2500) return;
        lastProgressEdit = now;
        const pct = Math.max(0, Math.min(100, Math.round(p.percent || 0)));
        const parts = [];
        if (p.speed) parts.push(t(lang, 'job.speed', { speed: formatBytes(p.speed) }));
        if (p.eta) parts.push(t(lang, 'job.eta', { eta: formatDuration(p.eta) }));
        const text = t(lang, 'job.downloading', {
          percent: pct,
          bar: progressBar(pct),
          extra: parts.length ? ` ${parts.join(' • ')}` : '',
          jobLine,
        });
        edit(text).catch(() => {});
      };

      let downloadResult = null;
      let meta = null;

      // Audio mode can be satisfied locally from an already-cached video for the same URL (ffmpeg extraction).
      if (job.mode === 'audio') {
        const videoEntry = this.cache.findVideoEntry(job.platform, job.normalized_url);
        if (videoEntry && videoEntry.meta_json) {
          const dir = this.cache.dirForKey(videoEntry.cache_key);
          const inputs = [];
          for (const item of videoEntry.items || []) {
            if ((item.send_type === 'video' || item.kind === 'video') && item.local_name) {
              const fp = path.join(dir, item.local_name);
              const st = await fsp.stat(fp).catch(() => null);
              if (st?.isFile() && st.size > 0) inputs.push(fp);
            }
          }
          if (inputs.length > 0) {
            try {
              await edit(`${t(lang, 'job.extracting_audio')}\n${jobLine}`);
              const audioDir = path.join(workRoot, 'from-cache');
              await ensureDir(audioDir);
              const audioFiles = await extractAudioFiles({
                inputs,
                outDir: audioDir,
                format: settings.audioFormat,
                bitrate: settings.audioBitrate,
                tools: this.tools,
                signal,
              });
              let bytes = 0;
              for (const f of audioFiles) bytes += await fileSize(f);
              if (audioFiles.length > 0) {
                downloadResult = {
                  engine: 'ffmpeg-cached-video',
                  engineTag: 'ffmpeg-cached-video',
                  files: audioFiles,
                  metaFiles: [],
                  totalBytes: bytes,
                  attemptDir: audioDir,
                  attemptsTried: 0,
                };
                try {
                  meta = JSON.parse(videoEntry.meta_json);
                } catch {
                  meta = { title: null, uploader: null, description: null, duration: null };
                }
              }
            } catch (err) {
              if (signal?.aborted) throw err;
              this.log.warn('audio extraction from cached video failed; downloading instead', {
                jobId: job.id,
                error: err.message,
              });
            }
          }
        }
      }

      if (!downloadResult) {
        downloadResult = await downloadMedia({
          job,
          settings,
          tools: this.tools,
          config: this.config,
          workRoot,
          signal,
          onProgress,
          logger: this.log,
        });
        meta = await readMetadata(downloadResult.metaFiles || []);
      }
      meta = normalizePostMeta(job.platform, meta);
      const descriptionText = buildDescriptionMessage(lang, meta.description, meta.title);

      // 3) Move media files to the persistent cache dir
      const cacheDir = this.cache.dirForKey(job.cache_key);
      await removeDir(cacheDir).catch(() => {});
      await ensureDir(cacheDir);
      const movedFiles = [];
      for (const src of downloadResult.files) {
        const dest = path.join(cacheDir, path.basename(src));
        await moveFile(src, dest);
        movedFiles.push(dest);
      }

      // 4) Prepare media for Telegram
      await edit(t(lang, 'job.preparing_files', { jobLine }));
      const prepared = await prepareMedia({ files: movedFiles, tools: this.tools, signal });
      if (prepared.length === 0) throw new AppError('NO_FILES', { raw: 'no deliverable files after preparation' });
      const maxItems = Math.max(1, Number(settings.maxAlbumItems) || 20);
      const itemsToSend = prepared.slice(0, maxItems);
      let totalBytes = 0;
      for (const item of itemsToSend) totalBytes += item.size || 0;
      const counts = countKinds(itemsToSend);
      const caption = buildCaption({
        lang,
        platform: job.platform,
        meta,
        items: itemsToSend,
        totalBytes,
        mode: job.mode,
      });

      // 5) Deliver
      const hasVideo = counts.videos > 0;
      const hasAudio = audioAvailability(itemsToSend, counts);
      const keyboard = this._toggleKeyboard(job, { hasVideo, hasAudio, mode: job.mode, lang });
      const summary = t(lang, 'common.files_summary', { count: itemsToSend.length, size: formatBytes(totalBytes) });
      await edit(t(lang, 'job.uploading', { summary, jobLine }));
      const results = await sendPrepared({
        bot: this.bot,
        chatId: job.chat_id,
        items: itemsToSend,
        caption,
        keyboard: keyboard?.markup,
        meta,
      });

      // Send the post description/caption as a follow-up message when available.
      await sendDescriptionMessage(this.bot, job.chat_id, descriptionText);

      if (itemsToSend.length > 1 && keyboard?.markup) {
        await callTelegram(() =>
          this.bot.api.sendMessage(job.chat_id, t(lang, 'buttons.toggle_followup'), { reply_markup: keyboard.markup }),
        ).catch(() => {});
      }

      // 6) Save cache (file_ids + local files for cacheTtlHours)
      const cacheItems = buildCacheItems(results);
      const deliveredNames = new Set(cacheItems.map((c) => c.local_name));
      const deliveredPrepared = itemsToSend.filter((it) => deliveredNames.has(it.localName));
      const deliveredCounts = countKinds(deliveredPrepared.length > 0 ? deliveredPrepared : itemsToSend);
      let deliveredBytes = 0;
      for (const it of deliveredPrepared) deliveredBytes += it.size || 0;
      const mediaType = deriveMediaType(deliveredPrepared.length > 0 ? deliveredPrepared : itemsToSend);
      this.cache.save({
        cacheKey: job.cache_key,
        url: job.url,
        normalizedUrl: job.normalized_url,
        platform: job.platform,
        mode: job.mode,
        mediaType,
        items: cacheItems,
        caption,
        description: descriptionText,
        metaJson: JSON.stringify(meta),
        hasVideo: deliveredCounts.videos > 0,
        hasAudio: hasAudio === true || (hasAudio === null && deliveredCounts.videos > 0),
        counts: deliveredCounts,
        totalBytes: deliveredBytes,
        ttlHours: settings.cacheTtlHours,
      });

      // 7) Complete + stats
      const completed = this.queue.complete(job.id, {
        result: { engine: downloadResult.engine, cached: false, attemptsTried: downloadResult.attemptsTried },
        mediaType,
        itemCount: cacheItems.length,
        totalBytes: deliveredBytes,
        counts: deliveredCounts,
      });
      this.stats.recordSuccess({
        job: completed || job,
        counts: deliveredCounts,
        itemCount: cacheItems.length,
        totalBytes: deliveredBytes,
        cached: false,
      });
      await edit(
        t(lang, 'job.success', {
          summary: t(lang, 'common.files_summary', { count: cacheItems.length, size: formatBytes(deliveredBytes) }),
          duration: formatMs(Date.now() - startedAt),
          jobLine,
        }),
        { reply_markup: { inline_keyboard: [] } },
      );

      // 8) Serve duplicate (waiting) jobs instantly from cache
      await this._serveWaiters(job, settings);

      this.log.info('job done', {
        jobId: job.id,
        platform: job.platform,
        mode: job.mode,
        engine: downloadResult.engine,
        items: cacheItems.length,
        bytes: deliveredBytes,
        ms: Date.now() - startedAt,
      });
    } catch (err) {
      await this._handleJobError(job, err, signal);
    } finally {
      if (workRoot) await removeDir(workRoot).catch(() => {});
    }
  }

  async _serveFromCache(job, cacheEntry, lang) {
    const jobLine = this._jobLine(lang, job.id);
    await editMessageSafe(
      this.bot,
      job.chat_id,
      job.status_message_id,
      t(lang, 'job.cache_sending', { jobLine }),
    );
    const keyboard = this._toggleKeyboard(job, {
      hasVideo: Boolean(cacheEntry.has_video),
      hasAudio: Boolean(cacheEntry.has_audio),
      mode: job.mode,
      lang,
    });
    let results;
    try {
      results = await sendCached({
        bot: this.bot,
        chatId: job.chat_id,
        cacheEntry,
        filesDir: this.filesDir,
        keyboard: keyboard?.markup,
      });
    } catch (err) {
      if (err instanceof CacheUnavailableError || isInvalidFileIdError(err) || err?.error_code === 400) {
        this.cache.invalidate(job.cache_key);
        this.log.warn('cache entry invalid; falling back to download', { jobId: job.id, error: describeTelegramError(err) });
        return false;
      }
      throw err;
    }

    const mergedItems = mergeCacheFileIds(cacheEntry.items, results);
    try {
      this.db.run('UPDATE media_cache SET items_json = ? WHERE cache_key = ?', JSON.stringify(mergedItems), job.cache_key);
    } catch {
      /* non fatal */
    }
    this.cache.touch(job.cache_key);
    await sendDescriptionMessage(this.bot, job.chat_id, cacheEntry.description || null);

    if (mergedItems.length > 1 && keyboard?.markup) {
      await callTelegram(() =>
        this.bot.api.sendMessage(job.chat_id, t(lang, 'buttons.toggle_followup'), { reply_markup: keyboard.markup }),
      ).catch(() => {});
    }

    const counts = {
      videos: cacheEntry.videos_count || 0,
      photos: cacheEntry.photos_count || 0,
      audios: cacheEntry.audios_count || 0,
    };
    this.queue.complete(job.id, {
      result: { cached: true, source: 'cache', hit: true },
      mediaType: cacheEntry.media_type,
      itemCount: mergedItems.length,
      totalBytes: cacheEntry.total_bytes || 0,
      counts,
    });
    this.stats.recordSuccess({
      job,
      counts,
      itemCount: mergedItems.length,
      totalBytes: cacheEntry.total_bytes || 0,
      cached: true,
    });
    await editMessageSafe(
      this.bot,
      job.chat_id,
      job.status_message_id,
      t(lang, 'job.cache_success', {
        summary: t(lang, 'common.files_summary', { count: mergedItems.length, size: formatBytes(cacheEntry.total_bytes || 0) }),
        jobLine,
      }),
      { reply_markup: { inline_keyboard: [] } },
    );
    // Any duplicate jobs attached to this parent also get the cached result instantly.
    await this._serveWaiters(job, this.settings.all());
    this.log.info('job served from cache', { jobId: job.id, items: mergedItems.length });
    return true;
  }

  async _serveWaiters(parentJob, settings) {
    const waiters = this.queue.getWaiting(parentJob.id);
    if (waiters.length === 0) return;
    const entry = this.cache.get(parentJob.cache_key);
    if (!entry) {
      for (const waiter of waiters) this.queue.promoteWaiter(waiter.id);
      return;
    }

    for (const waiter of waiters) {
      const lang = this._lang(waiter);
      const jobLine = this._jobLine(lang, waiter.id);
      try {
        await editMessageSafe(
          this.bot,
          waiter.chat_id,
          waiter.status_message_id,
          t(lang, 'job.waiter_preparing', { jobLine }),
        );
        const keyboard = this._toggleKeyboard(waiter, {
          hasVideo: Boolean(entry.has_video),
          hasAudio: Boolean(entry.has_audio),
          mode: waiter.mode,
          lang,
        });
        let results;
        try {
          results = await sendCached({
            bot: this.bot,
            chatId: waiter.chat_id,
            cacheEntry: entry,
            filesDir: this.filesDir,
            keyboard: keyboard?.markup,
          });
        } catch (err) {
          this.log.warn('waiter delivery failed; promoting waiter to own job', {
            waiterId: waiter.id,
            error: describeTelegramError(err),
          });
          this.queue.promoteWaiter(waiter.id);
          await editMessageSafe(
            this.bot,
            waiter.chat_id,
            waiter.status_message_id,
            t(lang, 'job.waiter_promoted', { jobLine }),
          );
          continue;
        }

        const mergedItems = mergeCacheFileIds(entry.items, results);
        this.cache.touch(parentJob.cache_key);
        await sendDescriptionMessage(this.bot, waiter.chat_id, entry.description || null);
        if (mergedItems.length > 1 && keyboard?.markup) {
          await callTelegram(() =>
            this.bot.api.sendMessage(waiter.chat_id, t(lang, 'buttons.toggle_followup'), { reply_markup: keyboard.markup }),
          ).catch(() => {});
        }
        const counts = {
          videos: entry.videos_count || 0,
          photos: entry.photos_count || 0,
          audios: entry.audios_count || 0,
        };
        this.queue.complete(waiter.id, {
          result: { cached: true, source: 'waiter', parentJobId: parentJob.id },
          mediaType: entry.media_type,
          itemCount: mergedItems.length,
          totalBytes: entry.total_bytes || 0,
          counts,
        });
        this.stats.recordSuccess({
          job: waiter,
          counts,
          itemCount: mergedItems.length,
          totalBytes: entry.total_bytes || 0,
          cached: true,
        });
        await editMessageSafe(
          this.bot,
          waiter.chat_id,
          waiter.status_message_id,
          t(lang, 'job.waiter_success', {
            summary: t(lang, 'common.files_summary', { count: mergedItems.length, size: formatBytes(entry.total_bytes || 0) }),
            jobLine,
          }),
          { reply_markup: { inline_keyboard: [] } },
        );
      } catch (err) {
        this.log.warn('unexpected waiter handling error', { waiterId: waiter.id, error: describeTelegramError(err) });
        this.queue.promoteWaiter(waiter.id);
      }
    }
  }

  async _handleJobError(job, err, signal) {
    const lang = this._lang(job);
    const jobLine = this._jobLine(lang, job.id);
    try {
      if (this.shuttingDown && signal?.aborted) {
        this.queue.requeueForShutdown(job.id);
        await editMessageSafe(
          this.bot,
          job.chat_id,
          job.status_message_id,
          t(lang, 'job.shutdown_queued', { jobLine }),
        );
        return;
      }
      if (signal?.aborted && signal.reason?.code === 'SHUTDOWN') {
        this.queue.requeueForShutdown(job.id);
        return;
      }

      let appErr;
      if (isUserBlockedError(err)) {
        setUserBlocked(this.db, job.user_id, true, 'blocked the bot');
        appErr = new AppError('USER_BLOCKED', { raw: describeTelegramError(err), type: 'user', retryable: false });
      } else if (err instanceof AppError) {
        appErr = err;
      } else if (err instanceof CacheUnavailableError) {
        appErr = new AppError('INTERNAL', { raw: err.message, engine: 'cache' });
      } else {
        appErr = appErrorFrom(err, 'INTERNAL');
      }

      if (appErr.retryable && job.attempts < job.max_attempts) {
        const delayMs = retryDelayMs(appErr.code, job.attempts);
        this.queue.scheduleRetry(job.id, {
          code: appErr.code,
          type: appErr.type,
          message: userMessageFor(appErr.code, lang),
          delayMs,
        });
        await editMessageSafe(
          this.bot,
          job.chat_id,
          job.status_message_id,
          t(lang, 'job.retry_scheduled', {
            code: escapeHtml(appErr.code),
            message: escapeHtml(userMessageFor(appErr.code, lang)),
            seconds: Math.round(delayMs / 1000),
            jobLine,
          }),
        );
        this.log.warn('job scheduled for retry', {
          jobId: job.id,
          code: appErr.code,
          attempt: job.attempts,
          maxAttempts: job.max_attempts,
          delayMs,
        });
        return;
      }

      await this._failJob(job, appErr, { notifyAdmin: appErr.code !== 'USER_BLOCKED', lang });
    } catch (inner) {
      this.log.error('job error handler failed', { jobId: job.id, error: inner?.stack || inner?.message || String(inner) });
    }
  }

  async _failJob(job, appErr, { notifyAdmin = true, lang = null } = {}) {
    const L = lang || this._lang(job);
    const jobLine = this._jobLine(L, job.id);
    let refunded = false;
    try {
      refunded = this.queue.claimRefund(job.id);
    } catch (err) {
      this.log.warn('refund failed', { jobId: job.id, error: err.message });
    }
    const failed = this.queue.fail(job.id, { code: appErr.code, type: appErr.type, message: userMessageFor(appErr.code, L) });
    this.stats.recordFailure({ job: failed || job });
    this.stats.logError({
      userId: job.user_id,
      jobId: job.id,
      platform: job.platform,
      code: appErr.code,
      type: appErr.type,
      message: appErr.raw || appErr.message,
      context: JSON.stringify({
        engine: appErr.engine || null,
        mode: job.mode,
        url: job.url,
        attempts: appErr.attempts || null,
      }),
    });

    const refundLine = refunded ? t(L, 'job.refund_line') : '';
    await editMessageSafe(
      this.bot,
      job.chat_id,
      job.status_message_id,
      `${t(L, 'job.failed_title')}\n${t(L, 'job.failed_body', {
        message: escapeHtml(userMessageFor(appErr.code, L)),
        code: escapeHtml(appErr.code),
        refundLine,
        jobLine,
      })}`,
      { reply_markup: { inline_keyboard: [] } },
    );

    // Waiting duplicates retry independently.
    const waiters = this.queue.getWaiting(job.id);
    for (const waiter of waiters) {
      this.queue.promoteWaiter(waiter.id);
      const wLang = this._lang(waiter);
      await editMessageSafe(
        this.bot,
        waiter.chat_id,
        waiter.status_message_id,
        t(wLang, 'job.waiter_joint_failed', { jobLine: this._jobLine(wLang, waiter.id) }),
      );
    }

    if (notifyAdmin) await this._notifyFailure(job, appErr);
    this.log.warn('job failed permanently', {
      jobId: job.id,
      code: appErr.code,
      type: appErr.type,
      engine: appErr.engine || null,
      raw: String(appErr.raw || '').slice(0, 200),
    });
  }

  async _notifyFailure(job, appErr) {
    if (!this.notifier) return;
    try {
      const user = getUser(this.db, job.user_id);
      const userLabel = user?.username ? `@${user.username} (${job.user_id})` : String(job.user_id);
      await this.notifier.sendThrottledLocalized(
        `jobfail:${appErr.code}:${job.platform}:${appErr.engine || ''}`,
        (lang) => {
          const enginePart = appErr.engine
            ? t(lang, 'admin.notify.engine_part', { engine: escapeHtml(appErr.engine) })
            : '';
          return [
            t(lang, 'admin.notify.job_failed_title'),
            t(lang, 'admin.notify.job_failed_job', { jobId: job.id, user: escapeHtml(userLabel) }),
            t(lang, 'admin.notify.job_failed_platform', { platform: escapeHtml(job.platform), mode: escapeHtml(job.mode) }),
            t(lang, 'admin.notify.job_failed_error', {
              code: escapeHtml(appErr.code),
              type: escapeHtml(appErr.type),
              engine: enginePart,
            }),
            t(lang, 'admin.notify.job_failed_raw', {
              raw: escapeHtml(truncate(appErr.raw || appErr.message || appErr.code, 320)),
            }),
            t(lang, 'admin.notify.job_failed_url', { url: escapeHtml(truncate(job.url, 180)) }),
          ].join('\n');
        },
        10 * 60_000,
      );
    } catch (err) {
      this.log.warn('admin failure notification failed', { error: err.message });
    }
  }
}
