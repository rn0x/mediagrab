import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/database.mjs';
import { Subscriptions } from '../src/core/subscriptions.mjs';
import { Settings } from '../src/core/settings.mjs';
import { getQuotaFor } from '../src/bot/helpers.mjs';

const silentLogger = { info() {}, warn() {}, error() {}, debug() {} };

test('Subscriptions caches membership for normal reads and force re-check detects leaving channels', async () => {
  const db = openDatabase(':memory:');
  db.run(
    'INSERT INTO required_chats (chat_id, title, username, invite_link, added_at) VALUES (?, ?, ?, ?, ?)',
    -1001,
    'Required Channel',
    'reqchan',
    'https://t.me/reqchan',
    Date.now(),
  );
  let status = 'member';
  let calls = 0;
  const bot = {
    api: {
      getChatMember: async () => {
        calls += 1;
        return { status, is_member: status === 'restricted' ? true : undefined };
      },
    },
  };
  const subs = new Subscriptions({ bot, db, logger: silentLogger });
  try {
    const first = await subs.checkMembership(7);
    assert.equal(first.ok, true);
    assert.equal(calls, 1);

    // Cached read hides a recent leave (used only for menus), force catches it immediately.
    status = 'left';
    const cached = await subs.checkMembership(7);
    assert.equal(cached.ok, true);
    assert.equal(calls, 1);

    const forced = await subs.checkMembership(7, { force: true });
    assert.equal(forced.ok, false);
    assert.equal(forced.missing.length, 1);
    assert.equal(calls, 2);

    // Re-joining and force-checking restores access.
    status = 'restricted';
    const back = await subs.checkMembership(7, { force: true });
    assert.equal(back.ok, true);
    assert.equal(calls, 3);

    // Quota for regular users uses the fresh membership result when force=true.
    const settings = new Settings(db);
    settings.set('freeDailyQuota', 5);
    settings.set('subscribedDailyQuota', 50);
    const deps = {
      db,
      settings,
      config: { adminIds: [999] },
      subscriptions: subs,
      logger: silentLogger,
    };
    status = 'left';
    const fresh = await getQuotaFor(7, deps, { force: true });
    assert.equal(fresh.subscribed, false);
    assert.equal(fresh.limit, 5);
    status = 'member';
    const rechecked = await getQuotaFor(7, deps, { force: true });
    assert.equal(rechecked.subscribed, true);
    assert.equal(rechecked.limit, 50);
  } finally {
    subs.stop();
  }
});
