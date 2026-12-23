import fs from 'node:fs';
import path from 'node:path';
import { config, requireBotToken, ensureDataDirs } from './config.mjs';
import { initLogger, closeLogger, logger as rootLogger } from './logger.mjs';
import { openDatabase } from './db/database.mjs';
import { Settings } from './core/settings.mjs';
import { MediaCache } from './core/cache.mjs';
import { JobQueue } from './core/queue.mjs';
import { Stats } from './core/stats.mjs';
import { RateLimiter } from './core/ratelimit.mjs';
import { Subscriptions } from './core/subscriptions.mjs';
import { ToolManager } from './tools/manager.mjs';
import { Notifier } from './bot/notify.mjs';
import { WorkerService } from './services/worker.mjs';
import { Scheduler } from './services/scheduler.mjs';
import { createBotInstance, setupBot, setBotCommands, setBotProfile } from './bot/bot.mjs';
import { escapeHtml } from './util/format.mjs';
import { t } from './i18n/index.mjs';

const startedAt = Date.now();

async function main() {
  requireBotToken();
  ensureDataDirs();
  initLogger({ level: config.logLevel, file: path.join(config.logsDir, 'app.log') });
  const log = rootLogger.child('app');

  log.info(`Starting ${config.appName} media downloader bot`, {
    brand: config.appName,
    version: config.appVersion,
    node: process.version,
    platform: process.platform,
    dataDir: config.dataDir,
    localBotApi: config.localBotApi,
  });

  const db = openDatabase(config.dbFile);
  const settings = new Settings(db);
  const cache = new MediaCache({ db, filesDir: config.filesDir, logger: log.child('cache') });
  const queue = new JobQueue({ db, logger: log.child('queue') });
  const stats = new Stats({ db, settings, logger: log.child('stats') });
  const limiter = new RateLimiter({ logger: log.child('ratelimit') });
  const tools = new ToolManager({ config, logger: log.child('tools'), settings });
  await tools.init();

  const bot = createBotInstance(config);
  await bot.init();
  log.info('Telegram bot authorized', { username: bot.botInfo.username, id: bot.botInfo.id });

  const notifier = new Notifier({
    bot,
    adminIds: config.adminIds,
    logger: log.child('notify'),
    timezone: settings.get('timezone'),
    db,
    settings,
  });
  tools.notifier = notifier;

  const subscriptions = new Subscriptions({ bot, db, logger: log.child('subscriptions') });

  const deps = {
    config,
    db,
    settings,
    cache,
    queue,
    stats,
    limiter,
    tools,
    notifier,
    subscriptions,
    worker: null,
    bot,
    startedAt,
    logger: rootLogger,
  };

  const worker = new WorkerService({
    db,
    bot,
    queue,
    cache,
    tools,
    settings,
    stats,
    config,
    notifier,
    logger: rootLogger,
  });
  deps.worker = worker;

  setupBot(bot, deps);
  await setBotCommands(bot, log, settings.get('defaultLanguage'));
  await setBotProfile(bot, log);

  const scheduler = new Scheduler({ config, db, cache, tools, settings, logger: rootLogger });

  // Write an early heartbeat so container health checks do not fail during first-time tool setup.
  try {
    fs.writeFileSync(config.heartbeatFile, String(Date.now()));
  } catch {
    /* ignore */
  }

  // Bootstrap missing tools (Docker image already contains everything; local dev may download on first run).
  if (!config.skipToolsBootstrap) {
    log.info('Checking/bootstrapping tools...');
    let steps = [];
    try {
      steps = await tools.bootstrap();
    } catch (err) {
      log.error('tools bootstrap crashed', { error: err.stack || err.message });
      steps = [{ tool: 'bootstrap', ok: false, error: err.message }];
    }
    const failures = steps.filter((s) => !s.ok);
    log.info('Tools ready', { versions: tools.versions, mode: tools.mode, failures: failures.map((f) => f.tool) });
    if (failures.length > 0) {
      await notifier
        .sendLocalized((lang) =>
          [
            t(lang, 'admin.notify.tools_boot_title'),
            ...failures.map((f) =>
              t(lang, 'admin.notify.tools_boot_item', {
                tool: escapeHtml(f.tool),
                error: escapeHtml(String(f.error || '').slice(0, 240)),
              }),
            ),
            '',
            t(lang, 'admin.notify.tools_boot_footer'),
          ].join('\n'),
        )
        .catch(() => {});
    }
  } else {
    await tools.refreshVersions().catch(() => {});
  }

  worker.start();
  scheduler.start();

  let shuttingDown = false;
  async function shutdown(reason, exitCode = 0) {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info('Shutting down...', { reason, exitCode });
    const forceTimer = setTimeout(() => {
      log.warn('Forced exit after shutdown timeout');
      process.exit(exitCode || 1);
    }, 15_000);
    forceTimer.unref?.();

    try {
      await bot.stop();
    } catch {
      /* ignore */
    }
    try {
      scheduler.stop();
    } catch {
      /* ignore */
    }
    try {
      notifier.stop();
      subscriptions.stop();
      limiter.stop();
    } catch {
      /* ignore */
    }
    try {
      await worker.stop({ timeoutMs: 10_000 });
    } catch {
      /* ignore */
    }
    try {
      await tools._saveState();
    } catch {
      /* ignore */
    }
    try {
      db.close();
    } catch {
      /* ignore */
    }
    closeLogger();
    clearTimeout(forceTimer);
    process.exit(exitCode);
  }

  process.on('SIGINT', () => void shutdown('SIGINT', 0));
  process.on('SIGTERM', () => void shutdown('SIGTERM', 0));
  process.on('unhandledRejection', (reason) => {
    const detail = reason instanceof Error ? reason.stack || reason.message : String(reason);
    log.error('unhandledRejection', { error: detail });
    notifier
      .sendThrottledLocalized(
        `unhandled:${String(reason?.message || reason).slice(0, 80)}`,
        (lang) =>
          `${t(lang, 'admin.notify.unhandled_title')}\n${t(lang, 'admin.notify.detail', { detail: escapeHtml(detail.slice(0, 600)) })}`,
        5 * 60_000,
      )
      .catch(() => {});
  });
  process.on('uncaughtException', (err) => {
    log.error('uncaughtException', { error: err.stack || err.message });
    notifier
      .sendThrottledLocalized(
        `uncaught:${String(err.message).slice(0, 80)}`,
        (lang) =>
          `${t(lang, 'admin.notify.uncaught_title')}\n${t(lang, 'admin.notify.detail', { detail: escapeHtml((err.stack || err.message || String(err)).slice(0, 700)) })}`,
        2 * 60_000,
      )
      .catch(() => {})
      .finally(() => {
        setTimeout(() => process.exit(1), 400);
      });
  });

  try {
    await bot.start({
      onStart: (info) => {
        log.info('Bot is now receiving updates', { username: info.username });
      },
    });
  } catch (err) {
    log.error('bot.start failed', { error: err.stack || err.message });
    await notifier
      .sendLocalized((lang) =>
        `${t(lang, 'admin.notify.bot_stopped_title')}\n${t(lang, 'admin.notify.detail', { detail: escapeHtml(String(err.message || err).slice(0, 600)) })}`,
      )
      .catch(() => {});
    await shutdown('start-failed', 1);
  }
}

main().catch((err) => {
  try {
    rootLogger.error('Fatal startup error', { error: err?.stack || err?.message || String(err) });
  } catch {
    console.error(err);
  }
  process.exit(1);
});
