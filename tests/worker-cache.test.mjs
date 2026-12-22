import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { openDatabase } from '../src/db/database.mjs';
import { Settings } from '../src/core/settings.mjs';
import { Stats } from '../src/core/stats.mjs';
import { MediaCache } from '../src/core/cache.mjs';
import { JobQueue } from '../src/core/queue.mjs';
import { upsertUser, getUser } from '../src/core/users.mjs';
import { WorkerService } from '../src/services/worker.mjs';

const silentLogger = { info() {}, warn() {}, error() {}, debug() {}, child() { return silentLogger; } };

function makeFakeBot() {
  const calls = [];
  return {
    calls,
    api: {
      async sendPhoto(chatId, media, extra) {
        calls.push({ method: 'sendPhoto', chatId, media, extra });
        return { message_id: 1000 + calls.length, photo: [{ file_id: typeof media === 'string' ? media : 'UPLOADED', file_unique_id: 'u1' }] };
      },
      async sendVideo(chatId, media, extra) {
        calls.push({ method: 'sendVideo', chatId, media, extra });
        return { message_id: 1000 + calls.length, video: { file_id: typeof media === 'string' ? media : 'UPLOADED', file_unique_id: 'u2' } };
      },
      async sendMessage(chatId, text, extra) {
        calls.push({ method: 'sendMessage', chatId, text, extra });
        return { message_id: 1000 + calls.length };
      },
      async editMessageText(chatId, messageId, text, extra) {
        calls.push({ method: 'editMessageText', chatId, messageId, text, extra });
        return true;
      },
    },
  };
}

test('worker serves cached media via file_id, counts stats and serves duplicate waiters', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'md-worker-test-'));
  const db = openDatabase(':memory:');
  const settings = new Settings(db);
  settings.set('freeDailyQuota', 10);
  settings.set('subscribedDailyQuota', 50);
  const stats = new Stats({ db, settings });
  const cache = new MediaCache({ db, filesDir: path.join(tmp, 'files'), logger: silentLogger });
  const queue = new JobQueue({ db, logger: silentLogger });
  const bot = makeFakeBot();
  const config = { workDir: path.join(tmp, 'work'), autoMaxFileSizeMb: 50, filesDir: path.join(tmp, 'files'), cookiesDir: path.join(tmp, 'cookies') };
  const worker = new WorkerService({
    db,
    bot,
    queue,
    cache,
    tools: { childEnv: () => process.env, resolveYtDlp: () => 'yt-dlp' },
    settings,
    stats,
    config,
    notifier: null,
    logger: silentLogger,
  });

  const now = Date.now();
  upsertUser(db, { id: 501, username: 'u1', first_name: 'U1' }, settings.get('timezone'), now);
  upsertUser(db, { id: 502, username: 'u2', first_name: 'U2' }, settings.get('timezone'), now + 1000);

  const key = 'b'.repeat(64);
  const quotaDay = stats.today(now);

  const first = queue.enqueue({
    userId: 501,
    chatId: 501,
    url: 'https://www.pinterest.com/pin/123/',
    normalizedUrl: 'https://www.pinterest.com/pin/123/',
    platform: 'pinterest',
    mode: 'video',
    cacheKey: key,
    statusMessageId: 9001,
    quotaDay,
    quotaLimit: 10,
    maxActivePerUser: 5,
    maxQueueSize: 100,
    now,
  });
  assert.equal(first.ok, true);
  assert.equal(first.job.status, 'queued');

  const second = queue.enqueue({
    userId: 502,
    chatId: 502,
    url: 'https://www.pinterest.com/pin/123/',
    normalizedUrl: 'https://www.pinterest.com/pin/123/',
    platform: 'pinterest',
    mode: 'video',
    cacheKey: key,
    statusMessageId: 9002,
    quotaDay,
    quotaLimit: 10,
    maxActivePerUser: 5,
    maxQueueSize: 100,
    now: now + 10,
  });
  assert.equal(second.ok, true);
  assert.equal(second.job.status, 'waiting');
  assert.equal(second.job.parent_job_id, first.job.id);

  // Simulate the media becoming cached before the parent job is processed.
  cache.save({
    cacheKey: key,
    url: 'https://www.pinterest.com/pin/123/',
    normalizedUrl: 'https://www.pinterest.com/pin/123/',
    platform: 'pinterest',
    mode: 'video',
    mediaType: 'photo',
    items: [{ kind: 'photo', send_type: 'photo', file_id: 'CACHED_FILE_ID', file_unique_id: 'u', local_name: 'a.jpg', size: 4 }],
    caption: '🖼 <b>Test</b>',
    hasVideo: false,
    hasAudio: false,
    counts: { videos: 0, photos: 1, audios: 0 },
    totalBytes: 4,
    ttlHours: 24,
    now,
  });

  const claimed = queue.claimNext(now + 20);
  assert.equal(claimed.id, first.job.id);

  await worker._processJob(claimed, new AbortController().signal);

  const doneParent = queue.getJob(first.job.id);
  const doneWaiter = queue.getJob(second.job.id);
  assert.equal(doneParent.status, 'done');
  assert.equal(doneWaiter.status, 'done');

  const photoCalls = bot.calls.filter((c) => c.method === 'sendPhoto');
  assert.equal(photoCalls.length, 2);
  assert.equal(photoCalls[0].media, 'CACHED_FILE_ID');
  assert.equal(photoCalls[0].extra.caption, '🖼 <b>Test</b>');
  assert.equal(photoCalls[0].extra.parse_mode, 'HTML');
  assert.equal(photoCalls[1].media, 'CACHED_FILE_ID');

  const u1 = getUser(db, 501);
  const u2 = getUser(db, 502);
  assert.equal(u1.downloads_count, 1);
  assert.equal(u1.photos_count, 1);
  assert.equal(u2.downloads_count, 1);
  assert.equal(u2.photos_count, 1);

  const entry = cache.get(key);
  assert.ok(entry);
  assert.equal(entry.hits, 2);

  const agg = stats.aggregates();
  assert.equal(agg.today.cache_hits, 2);
  const pinterest = agg.platforms.find((p) => p.platform === 'pinterest');
  assert.equal(pinterest.jobs_done, 2);
  assert.equal(pinterest.photos, 2);
  assert.equal(pinterest.bytes, 0); // cache hits do not add downloaded bytes

  await fsp.rm(tmp, { recursive: true, force: true });
});
