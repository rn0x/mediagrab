import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/database.mjs';
import { Settings } from '../src/core/settings.mjs';
import { JobQueue } from '../src/core/queue.mjs';
import { getQuotaFor } from '../src/bot/helpers.mjs';
import * as texts from '../src/bot/texts.mjs';
import * as kb from '../src/bot/keyboards.mjs';

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };
const ADMIN_ID = 42;

function makeDeps() {
  const db = openDatabase(':memory:');
  const settings = new Settings(db);
  const deps = {
    db,
    settings,
    config: { adminIds: [ADMIN_ID] },
    logger: silentLogger,
    subscriptions: {
      listChats: () => [{ chat_id: -1001, title: 'Required Channel', username: 'reqchan' }],
      checkMembership: async () => {
        throw new Error('membership check must not run for admins');
      },
    },
  };
  return { db, settings, deps };
}

test('admins get unlimited quota without membership checks; regular users keep limits', async () => {
  const { db, deps } = makeDeps();
  const adminQuota = await getQuotaFor(ADMIN_ID, deps);
  assert.equal(adminQuota.unlimited, true);
  assert.equal(adminQuota.used, 0);
  assert.equal(adminQuota.limit, null);
  assert.equal(adminQuota.remaining, Infinity);
  assert.equal(adminQuota.subscribed, false);
  assert.ok(adminQuota.day);
  assert.equal(adminQuota.membership.ok, true);
  assert.equal(adminQuota.membership.chats.length, 1);

  const regularQuota = await getQuotaFor(7, {
    ...deps,
    subscriptions: {
      listChats: () => [{ chat_id: -1001, title: 'Required Channel' }],
      checkMembership: async () => ({ ok: true, missing: [], chats: [{ chat_id: -1001, title: 'Required Channel' }] }),
    },
  });
  assert.notEqual(regularQuota.unlimited, true);
  assert.equal(regularQuota.subscribed, true);
  assert.equal(regularQuota.remaining, Number(deps.settings.get('subscribedDailyQuota')));

  // Settings are untouched by admin quota checks.
  assert.equal(db.get('SELECT COUNT(*) AS c FROM quota_usage').c, 0);
});

test('queue skipQuota + skipUserLimit lets admins enqueue without consuming quota or per-user cap', () => {
  const { db } = makeDeps();
  const queue = new JobQueue({ db, logger: silentLogger });
  const base = {
    userId: ADMIN_ID,
    chatId: ADMIN_ID,
    url: 'https://www.youtube.com/watch?v=a',
    normalizedUrl: 'https://www.youtube.com/watch?v=a',
    platform: 'youtube',
    mode: 'video',
    quotaDay: '2026-12-23',
    quotaLimit: 0,
    maxActivePerUser: 1,
    maxQueueSize: 10,
    skipQuota: true,
    skipUserLimit: true,
  };
  const first = queue.enqueue({ ...base, cacheKey: 'admin-1' });
  const second = queue.enqueue({ ...base, cacheKey: 'admin-2' });
  assert.equal(first.ok, true);
  assert.equal(second.ok, true);
  assert.equal(first.job.quota_day, null);
  assert.equal(second.job.quota_day, null);
  assert.equal(db.get('SELECT COUNT(*) AS c FROM quota_usage').c, 0);
  // No reserved quota means there is nothing to refund on failure.
  assert.equal(queue.claimRefund(first.job.id), false);
  assert.equal(db.get('SELECT COUNT(*) AS c FROM quota_usage').c, 0);

  // Regular users remain bounded by both quota and per-user active jobs.
  const user1 = queue.enqueue({ ...base, userId: 100, chatId: 100, cacheKey: 'u-1', quotaLimit: 1, skipQuota: false, skipUserLimit: false, maxActivePerUser: 5 });
  assert.equal(user1.ok, true);
  const user2 = queue.enqueue({ ...base, userId: 100, chatId: 100, cacheKey: 'u-2', quotaLimit: 1, skipQuota: false, skipUserLimit: false, maxActivePerUser: 5 });
  assert.equal(user2.ok, false);
  assert.equal(user2.reason, 'quota');
  assert.equal(db.get('SELECT used FROM quota_usage WHERE user_id = 100').used, 1);

  const user3 = queue.enqueue({ ...base, userId: 101, chatId: 101, cacheKey: 'u-3', quotaLimit: 5, skipQuota: false, skipUserLimit: false, maxActivePerUser: 1 });
  assert.equal(user3.ok, true);
  const user4 = queue.enqueue({ ...base, userId: 101, chatId: 101, cacheKey: 'u-4', quotaLimit: 5, skipQuota: false, skipUserLimit: false, maxActivePerUser: 1 });
  assert.equal(user4.ok, false);
  assert.equal(user4.reason, 'user_limit');

  // Global queue capacity still applies to admins (system protection).
  const full = queue.enqueue({ ...base, cacheKey: 'admin-full', maxQueueSize: 3 });
  assert.equal(full.ok, false);
  assert.equal(full.reason, 'queue_full');
});

test('admin texts show unlimited status and hide required-channel prompts', async () => {
  const { deps } = makeDeps();
  const quota = await getQuotaFor(ADMIN_ID, deps);
  const requiredChats = deps.subscriptions.listChats();

  assert.match(texts.quotaLine('en', quota), /admin.*unlimited/i);
  assert.match(texts.quotaLine('ar', quota), /مدير/);

  const start = texts.startText('en', { firstName: 'Admin', quota, requiredChats: [], cacheTtlHours: 24 });
  assert.match(start, /unlimited downloads/i);
  assert.equal(/Required Channel|refresh your quota/i.test(start), false);
  // Even if channels are passed in, unlimited accounts never see the join prompt.
  const startWithChannels = texts.startText('en', { firstName: 'Admin', quota, requiredChats, cacheTtlHours: 24 });
  assert.equal(/Required Channel|Higher quota/i.test(startWithChannels), false);

  const stats = texts.userStatsText('en', {
    user: { id: ADMIN_ID, username: 'boss', created_at: Date.now(), requests_count: 3, downloads_count: 2, failed_count: 1, videos_count: 2, photos_count: 0, audios_count: 0, items_count: 2, bytes_total: 2048 },
    quota,
    timezone: 'Asia/Riyadh',
  });
  assert.match(stats, /Administrator \(unlimited\)/);
  assert.match(stats, /unlimited downloads/i);

  const info = texts.adminUserInfoText('en', {
    user: { id: ADMIN_ID + 1, username: 'other', first_name: 'Other', is_blocked: 0, created_at: Date.now(), last_seen_at: Date.now(), requests_count: 1, downloads_count: 1, failed_count: 0, videos_count: 1, photos_count: 0, audios_count: 0, items_count: 1, bytes_total: 10 },
    quota: await getQuotaFor(ADMIN_ID, deps),
    jobs: { c: 1, done: 1 },
    timezone: 'Asia/Riyadh',
  });
  assert.equal(/null|Infinity|NaN/.test(info), false);
  assert.match(info, /unlimited downloads/i);

  const menu = JSON.stringify(kb.mainMenuKeyboard('ar', { isAdmin: true, requiredChats: [] }));
  assert.equal(menu.includes('subchk'), false);
});
