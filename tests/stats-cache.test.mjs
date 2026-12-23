import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { openDatabase } from '../src/db/database.mjs';
import { Settings } from '../src/core/settings.mjs';
import { Stats } from '../src/core/stats.mjs';
import { MediaCache } from '../src/core/cache.mjs';
import { upsertUser, getUser, setUserBlocked } from '../src/core/users.mjs';
import { countKinds, deriveMediaType } from '../src/services/worker.mjs';

const tz = 'Asia/Riyadh';
const now = Date.now();

function setupStats() {
  const db = openDatabase(':memory:');
  const settings = new Settings(db);
  const stats = new Stats({ db, settings });
  return { db, settings, stats };
}

const from = { id: 42, username: 'tester', first_name: 'Test', last_name: null, language_code: 'ar' };

test('new users increment daily new_users only once', () => {
  const { db, stats } = setupStats();
  const u1 = upsertUser(db, from, tz, now);
  assert.equal(u1.id, 42);
  assert.equal(u1.username, 'tester');
  const u2 = upsertUser(db, { ...from, username: 'tester2' }, tz, now + 1000);
  assert.equal(u2.username, 'tester2');
  assert.equal(db.get('SELECT COUNT(*) AS c FROM users').c, 1);
  const agg = stats.aggregates();
  assert.equal(agg.today.new_users, 1);
  assert.equal(agg.totals.users, 1);
});

test('recordSuccess updates user, platform and daily aggregates', () => {
  const { db, stats } = setupStats();
  upsertUser(db, from, tz, now);
  const job = { user_id: 42, platform: 'instagram' };
  stats.recordSuccess({ job, counts: { videos: 1, photos: 3, audios: 0 }, itemCount: 4, totalBytes: 5000, day: stats.today(), now });
  // Cached hit: no extra bytes, +1 cache hit.
  stats.recordSuccess({ job, counts: { videos: 1, photos: 3, audios: 0 }, itemCount: 4, totalBytes: 5000, day: stats.today(), cached: true, now: now + 1000 });
  const user = getUser(db, 42);
  assert.equal(user.downloads_count, 2);
  assert.equal(user.videos_count, 2);
  assert.equal(user.photos_count, 6);
  assert.equal(user.items_count, 8);
  assert.equal(user.bytes_total, 5000);

  const agg = stats.aggregates();
  assert.equal(agg.platforms.length, 1);
  assert.equal(agg.platforms[0].jobs_done, 2);
  assert.equal(agg.platforms[0].photos, 6);
  assert.equal(agg.platforms[0].bytes, 5000);
  assert.equal(agg.today.jobs_done, 2);
  assert.equal(agg.today.cache_hits, 1);
  assert.equal(agg.today.bytes, 5000);
});

test('publicTotals returns lightweight aggregate counters for /start statistics', () => {
  const { db, stats } = setupStats();
  upsertUser(db, from, tz, now);
  upsertUser(db, { ...from, id: 77, username: 'second' }, tz, now);
  db.run('UPDATE users SET requests_count = 3 WHERE id = 42');
  db.run('UPDATE users SET requests_count = 2 WHERE id = 77');
  stats.recordSuccess({
    job: { user_id: 42, platform: 'youtube' },
    counts: { videos: 1, photos: 0, audios: 0 },
    itemCount: 1,
    totalBytes: 2048,
    day: stats.today(),
    now,
  });
  stats.recordSuccess({
    job: { user_id: 77, platform: 'instagram' },
    counts: { videos: 0, photos: 4, audios: 1 },
    itemCount: 5,
    totalBytes: 8192,
    day: stats.today(),
    now: now + 1000,
  });
  const totals = stats.publicTotals();
  assert.equal(totals.users, 2);
  assert.equal(totals.requests, 5);
  assert.equal(totals.downloads, 2);
  assert.equal(totals.videos, 1);
  assert.equal(totals.photos, 4);
  assert.equal(totals.audios, 1);
  assert.equal(totals.items, 6);
  assert.equal(totals.bytes, 10240);

  // Empty database still returns zeroed counters instead of nulls.
  const empty = setupStats();
  assert.deepEqual({ ...empty.stats.publicTotals() }, {
    users: 0,
    requests: 0,
    downloads: 0,
    videos: 0,
    photos: 0,
    audios: 0,
    items: 0,
    bytes: 0,
  });
});

test('recordFailure and error logging update failure counters', () => {
  const { db, stats } = setupStats();
  upsertUser(db, from, tz, now);
  const job = { user_id: 42, platform: 'tiktok', id: 7, mode: 'video', url: 'https://tiktok.com/x' };
  stats.recordFailure({ job, day: stats.today(), now });
  stats.logError({ userId: 42, jobId: 7, platform: 'tiktok', code: 'LOGIN_REQUIRED', type: 'user', message: 'cookies needed', context: '{}', now });
  const user = getUser(db, 42);
  assert.equal(user.failed_count, 1);
  const agg = stats.aggregates();
  assert.equal(agg.platforms[0].jobs_failed, 1);
  assert.equal(agg.today.jobs_failed, 1);
  assert.equal(agg.errors24h, 1);
  const recent = db.get('SELECT * FROM error_logs');
  assert.equal(recent.code, 'LOGIN_REQUIRED');
});

test('blocking a user persists', () => {
  const { db } = setupStats();
  upsertUser(db, from, tz, now);
  setUserBlocked(db, 42, true, 'spam', now);
  assert.equal(getUser(db, 42).is_blocked, 1);
  setUserBlocked(db, 42, false, null, now);
  assert.equal(getUser(db, 42).is_blocked, 0);
});

test('media cache stores entries, honors expiry and cleanup removes rows and directories', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'md-cache-test-'));
  const db = openDatabase(':memory:');
  const cache = new MediaCache({ db, filesDir: tmp, logger: { warn() {}, info() {} } });
  const key = 'a'.repeat(64);
  const dir = cache.dirForKey(key);
  await fsp.mkdir(dir, { recursive: true });
  await fsp.writeFile(path.join(dir, 'file.jpg'), 'hello');

  const expiresAt = cache.save({
    cacheKey: key,
    url: 'https://example.com/p/1',
    normalizedUrl: 'https://example.com/p/1',
    platform: 'generic',
    mode: 'video',
    mediaType: 'photo',
    items: [{ kind: 'photo', send_type: 'photo', file_id: 'FILE_ID', local_name: 'file.jpg' }],
    caption: 'cap',
    hasVideo: false,
    hasAudio: false,
    counts: { videos: 0, photos: 1, audios: 0 },
    totalBytes: 5,
    ttlHours: 24,
    now,
  });
  assert.equal(expiresAt, now + 24 * 3600_000);

  const hit = cache.get(key, now + 1000);
  assert.ok(hit);
  assert.equal(hit.items.length, 1);
  assert.equal(hit.caption, 'cap');
  assert.equal(cache.get(key, now + 24 * 3600_000 + 1), null);

  cache.touch(key, now + 2000);
  assert.equal(cache.get(key, now + 1000).hits, 1);

  const removed = await cache.cleanup(now + 24 * 3600_000 + 5);
  assert.equal(removed, 1);
  assert.equal(cache.getAny(key), null);
  await assert.rejects(fsp.stat(dir));
  await fsp.rm(tmp, { recursive: true, force: true });
});

test('media classification helpers count media kinds', () => {
  const items = [
    { kind: 'photo' },
    { kind: 'photo' },
    { kind: 'video' },
    { kind: 'audio' },
    { kind: 'document' },
  ];
  assert.deepEqual(countKinds(items), { videos: 1, photos: 2, audios: 1 });
  assert.equal(deriveMediaType([{ kind: 'photo' }]), 'photo');
  assert.equal(deriveMediaType([{ kind: 'photo' }, { kind: 'photo' }]), 'photos');
  assert.equal(deriveMediaType([{ kind: 'photo' }, { kind: 'video' }]), 'mixed');
  assert.equal(deriveMediaType([]), 'document');
});
