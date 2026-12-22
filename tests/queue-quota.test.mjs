import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/database.mjs';
import { JobQueue } from '../src/core/queue.mjs';
import { getUsed, incrementUsage, decrementUsage, getQuotaInfo, getDailyLimit } from '../src/core/quota.mjs';
import { createPendingRequest } from '../src/core/requests.mjs';
import { Settings } from '../src/core/settings.mjs';

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };

function makeQueue() {
  const db = openDatabase(':memory:');
  const queue = new JobQueue({ db, logger: silentLogger });
  return { db, queue };
}

let seq = 0;
function baseJob(overrides = {}) {
  seq += 1;
  return {
    userId: 1001,
    chatId: 1001,
    url: `https://www.youtube.com/watch?v=video${seq}`,
    normalizedUrl: `https://www.youtube.com/watch?v=video${seq}`,
    platform: 'youtube',
    mode: 'video',
    cacheKey: `key-${seq}`,
    quotaDay: '2026-12-22',
    quotaLimit: 2,
    maxActivePerUser: 10,
    maxQueueSize: 100,
    ...overrides,
  };
}

test('queue enqueue enforces daily quota and allows exactly limit jobs', () => {
  const { db, queue } = makeQueue();
  const r1 = queue.enqueue(baseJob({ cacheKey: 'a' }));
  const r2 = queue.enqueue(baseJob({ cacheKey: 'b' }));
  const r3 = queue.enqueue(baseJob({ cacheKey: 'c' }));
  assert.equal(r1.ok, true);
  assert.equal(r2.ok, true);
  assert.equal(r3.ok, false);
  assert.equal(r3.reason, 'quota');
  assert.equal(getUsed(db, 1001, '2026-12-22'), 2);
});

test('queue dedupes in-flight identical cache keys into waiting jobs attached to parent', () => {
  const { queue } = makeQueue();
  const first = queue.enqueue(baseJob({ cacheKey: 'same', userId: 1, chatId: 1, quotaLimit: 5 }));
  const second = queue.enqueue(baseJob({ cacheKey: 'same', userId: 2, chatId: 2, quotaLimit: 5 }));
  assert.equal(first.ok, true);
  assert.equal(first.duplicate, false);
  assert.equal(first.job.status, 'queued');
  assert.equal(second.ok, true);
  assert.equal(second.duplicate, true);
  assert.equal(second.job.status, 'waiting');
  assert.equal(second.job.parent_job_id, first.job.id);

  const claimed = queue.claimNext();
  assert.equal(claimed.id, first.job.id);
  assert.equal(claimed.status, 'processing');
  assert.equal(claimed.attempts, 1);

  // A fresh cache hit bypasses in-flight dedupe.
  const third = queue.enqueue(baseJob({ cacheKey: 'same', userId: 3, chatId: 3, quotaLimit: 5, hasFreshCache: true }));
  assert.equal(third.ok, true);
  assert.equal(third.job.status, 'queued');

  const waiters = queue.getWaiting(first.job.id);
  assert.equal(waiters.length, 1);
  assert.equal(waiters[0].id, second.job.id);
});

test('pending request can only be consumed once', () => {
  const { db, queue } = makeQueue();
  const reqId = createPendingRequest(db, {
    userId: 5,
    chatId: 5,
    url: 'https://x.com/a/status/1',
    normalizedUrl: 'https://x.com/a/status/1',
    platform: 'twitter',
  });
  const r1 = queue.enqueue(baseJob({ userId: 5, chatId: 5, pendingRequestId: reqId, cacheKey: 'c1', quotaLimit: 5 }));
  assert.equal(r1.ok, true);
  const req = db.get('SELECT * FROM pending_requests WHERE id = ?', reqId);
  assert.ok(req.used_at > 0);
  const r2 = queue.enqueue(baseJob({ userId: 5, chatId: 5, pendingRequestId: reqId, cacheKey: 'c2', quotaLimit: 5 }));
  assert.equal(r2.ok, false);
  assert.equal(r2.reason, 'pending_used');
  // Quota was not consumed by the rejected second attempt.
  assert.equal(getUsed(db, 5, '2026-12-22'), 1);
});

test('pending request belonging to another user is rejected', () => {
  const { db, queue } = makeQueue();
  const reqId = createPendingRequest(db, {
    userId: 5,
    chatId: 5,
    url: 'https://x.com/a/status/1',
    normalizedUrl: 'https://x.com/a/status/1',
    platform: 'twitter',
  });
  const r = queue.enqueue(baseJob({ userId: 6, chatId: 6, pendingRequestId: reqId, cacheKey: 'z', quotaLimit: 5 }));
  assert.equal(r.ok, false);
  assert.equal(r.reason, 'pending_missing');
});

test('per-user active limit and global queue limit are enforced', () => {
  const { queue } = makeQueue();
  const a = queue.enqueue(baseJob({ userId: 1, chatId: 1, cacheKey: 'k1', quotaLimit: 5, maxActivePerUser: 1 }));
  assert.equal(a.ok, true);
  const b = queue.enqueue(baseJob({ userId: 1, chatId: 1, cacheKey: 'k2', quotaLimit: 5, maxActivePerUser: 1 }));
  assert.equal(b.ok, false);
  assert.equal(b.reason, 'user_limit');

  const c = queue.enqueue(baseJob({ userId: 2, chatId: 2, cacheKey: 'k3', quotaLimit: 5, maxQueueSize: 1 }));
  assert.equal(c.ok, false);
  assert.equal(c.reason, 'queue_full');
});

test('refund happens at most once per job and restores quota', () => {
  const { db, queue } = makeQueue();
  const r = queue.enqueue(baseJob({ cacheKey: 'k', quotaLimit: 1 }));
  assert.equal(getUsed(db, 1001, '2026-12-22'), 1);
  assert.equal(queue.claimRefund(r.job.id), true);
  assert.equal(queue.claimRefund(r.job.id), false);
  assert.equal(getUsed(db, 1001, '2026-12-22'), 0);
  // Cannot go below zero.
  decrementUsage(db, 1001, '2026-12-22');
  assert.equal(getUsed(db, 1001, '2026-12-22'), 0);
});

test('job lifecycle: processing -> retry -> processing -> complete', () => {
  const { queue } = makeQueue();
  const r = queue.enqueue(baseJob({ cacheKey: 'life', quotaLimit: 3 }));
  const now = Date.now();
  const claimed = queue.claimNext(now);
  assert.equal(claimed.id, r.job.id);
  assert.equal(claimed.attempts, 1);

  queue.scheduleRetry(r.job.id, { code: 'TIMEOUT', type: 'system', message: 'timeout', delayMs: 5000, now });
  const waiting = queue.getJob(r.job.id);
  assert.equal(waiting.status, 'queued');
  assert.equal(waiting.next_attempt_at, now + 5000);
  assert.equal(queue.claimNext(now + 1000), null);
  const claimed2 = queue.claimNext(now + 5000);
  assert.equal(claimed2.id, r.job.id);
  assert.equal(claimed2.attempts, 2);

  queue.complete(r.job.id, {
    result: { engine: 'yt-dlp' },
    mediaType: 'video',
    itemCount: 1,
    totalBytes: 1234,
    counts: { videos: 1, photos: 0, audios: 0 },
    now: now + 6000,
  });
  const done = queue.getJob(r.job.id);
  assert.equal(done.status, 'done');
  assert.equal(done.total_bytes, 1234);
  assert.equal(done.videos_count, 1);
  assert.ok(done.finished_at >= done.started_at);
});

test('fail marks job failed and keeps error fields', () => {
  const { queue } = makeQueue();
  const r = queue.enqueue(baseJob({ cacheKey: 'fail' }));
  queue.claimNext();
  queue.fail(r.job.id, { code: 'NO_MEDIA', type: 'user', message: 'no media' });
  const j = queue.getJob(r.job.id);
  assert.equal(j.status, 'failed');
  assert.equal(j.error_code, 'NO_MEDIA');
  assert.equal(j.error_type, 'user');
});

test('crash recovery requeues processing jobs and promotes orphaned waiters', () => {
  const { db, queue } = makeQueue();
  const a = queue.enqueue(baseJob({ userId: 1, chatId: 1, cacheKey: 'rec-a', quotaLimit: 5 }));
  const b = queue.enqueue(baseJob({ userId: 2, chatId: 2, cacheKey: 'rec-a', quotaLimit: 5 }));
  queue.claimNext();
  assert.equal(queue.getJob(b.job.id).status, 'waiting');

  // Simulate a crash right after the parent finished without serving the waiter.
  db.run("UPDATE jobs SET status = 'done', finished_at = ? WHERE id = ?", Date.now(), a.job.id);
  db.run("UPDATE jobs SET status = 'processing' WHERE id = ?", b.job.id);
  const rec = queue.recover();
  assert.equal(rec.requeuedProcessing, 1);
  assert.equal(queue.getJob(b.job.id).status, 'queued');
  assert.equal(queue.getJob(b.job.id).parent_job_id, null);
});

test('requeueForShutdown decrements attempts so the retry budget is preserved', () => {
  const { queue } = makeQueue();
  const r = queue.enqueue(baseJob({ cacheKey: 'shutdown' }));
  const c = queue.claimNext();
  assert.equal(c.attempts, 1);
  queue.requeueForShutdown(r.job.id);
  const j = queue.getJob(r.job.id);
  assert.equal(j.status, 'queued');
  assert.equal(j.attempts, 0);
});

test('quota helpers compute limits and usage', () => {
  const db = openDatabase(':memory:');
  incrementUsage(db, 1, '2026-12-22');
  incrementUsage(db, 1, '2026-12-22');
  assert.equal(getUsed(db, 1, '2026-12-22'), 2);
  const settings = new Settings(db);
  settings.set('freeDailyQuota', 5);
  settings.set('subscribedDailyQuota', 50);
  const all = settings.all();
  assert.equal(getDailyLimit(all, false), 5);
  assert.equal(getDailyLimit(all, true), 50);
  const info = getQuotaInfo({ db, settings: all, userId: 1, isSubscribed: false, timezone: 'Asia/Riyadh', now: Date.UTC(2026, 11, 22, 12) });
  assert.equal(info.day, '2026-12-22');
  assert.equal(info.used, 2);
  assert.equal(info.remaining, 3);
});
