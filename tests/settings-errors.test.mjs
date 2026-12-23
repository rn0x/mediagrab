import test from 'node:test';
import assert from 'node:assert/strict';
import { parseSettingValue, Settings, SETTING_KEYS, describeSettingValue } from '../src/core/settings.mjs';
import { classifyFailure, AppError, ERROR_DEFS, appErrorFrom } from '../src/core/errors.mjs';
import { RateLimiter } from '../src/core/ratelimit.mjs';
import { dayKey, isValidTimeZone, sha256Hex } from '../src/util/time.mjs';
import { escapeHtml, formatBytes, formatDuration, truncate, progressBar } from '../src/util/format.mjs';
import { compareVersions } from '../src/tools/manager.mjs';
import { openDatabase } from '../src/db/database.mjs';

test('setting validation accepts valid values and rejects invalid ones', () => {
  assert.deepEqual(parseSettingValue('freeDailyQuota', '7'), { ok: true, value: 7 });
  assert.equal(parseSettingValue('freeDailyQuota', '-1').ok, false);
  assert.equal(parseSettingValue('freeDailyQuota', 'abc').ok, false);
  assert.equal(parseSettingValue('freeDailyQuota', '5.5').ok, false);
  assert.deepEqual(parseSettingValue('subscribedDailyQuota', 50), { ok: true, value: 50 });
  assert.deepEqual(parseSettingValue('maintenanceMode', 'تشغيل'), { ok: true, value: true });
  assert.deepEqual(parseSettingValue('maintenanceMode', 'ايقاف'), { ok: true, value: false });
  assert.deepEqual(parseSettingValue('maintenanceMode', false), { ok: true, value: false });
  assert.equal(parseSettingValue('maintenanceMode', 'maybe').ok, false);
  assert.deepEqual(parseSettingValue('maxVideoHeight', '720'), { ok: true, value: 720 });
  assert.equal(parseSettingValue('maxVideoHeight', '999').ok, false);
  assert.deepEqual(parseSettingValue('audioFormat', 'MP3'), { ok: true, value: 'mp3' });
  assert.equal(parseSettingValue('audioFormat', 'wav').ok, false);
  assert.deepEqual(parseSettingValue('timezone', 'Asia/Riyadh'), { ok: true, value: 'Asia/Riyadh' });
  assert.equal(parseSettingValue('timezone', 'Mars/Olympus').ok, false);
  assert.equal(parseSettingValue('maintenanceMessage', '').ok, false);
  assert.equal(parseSettingValue('maintenanceMessage', 'x'.repeat(501)).ok, false);
  assert.equal(parseSettingValue('unknownKey', '1').ok, false);
});

test('settings persist to sqlite and reload in a new instance', () => {
  const db = openDatabase(':memory:');
  const s1 = new Settings(db);
  assert.equal(s1.get('freeDailyQuota'), 5);
  assert.equal(s1.set('freeDailyQuota', '12').ok, true);
  assert.equal(s1.set('maxVideoHeight', 720).ok, true);
  assert.equal(s1.set('freeDailyQuota', 'bad').ok, false);
  const s2 = new Settings(db);
  assert.equal(s2.get('freeDailyQuota'), 12);
  assert.equal(s2.get('maxVideoHeight'), 720);
  assert.equal(Object.keys(s2.all()).length, SETTING_KEYS.length);
  assert.match(describeSettingValue('maxVideoHeight', 720), /720p/);
  assert.match(describeSettingValue('maintenanceMode', true), /Enabled/i);
  assert.match(describeSettingValue('maintenanceMode', true, 'ar'), /مفعّل/);
});

test('classifyFailure maps common yt-dlp/gallery-dl errors to stable codes', () => {
  const cases = [
    ['ERROR: Sign in to confirm you are not a bot', 'LOGIN_REQUIRED'],
    ['ERROR: Unsupported URL: https://example.com/foo', 'UNSUPPORTED_URL'],
    ['ERROR: [youtube] abc: Private video. Sign in if you have access', 'PRIVATE_CONTENT'],
    ['ERROR: [youtube] abc: Video unavailable', 'NOT_FOUND'],
    ['ERROR: Unable to download webpage: HTTP Error 429: Too Many Requests', 'RATE_LIMITED'],
    ['ERROR: unable to download video data: HTTP Error 403: Forbidden', 'FORBIDDEN'],
    ['ERROR: [youtube] abc: Requested format is not available', 'FORMAT_UNAVAILABLE'],
    ['ERROR: [youtube] abc: No video formats found!', 'NO_MEDIA'],
    ['ERROR: [instagram] abc: There is no video in this post', 'NO_MEDIA'],
    ['ERROR: [youtube] abc: This video is not available in your country', 'GEO_BLOCKED'],
    ['ERROR: [tiktok] Unable to extract webpage video data', 'EXTRACTOR_ERROR'],
    ['Traceback... KeyError: something', 'EXTRACTOR_ERROR'],
    ['urllib.error.URLError: <urlopen error timed out>', 'TIMEOUT'],
    ['ConnectionResetError: [Errno 104] Connection reset by peer', 'NETWORK'],
    ['OSError: [Errno 28] No space left on device', 'DISK_FULL'],
  ];
  for (const [stderr, code] of cases) {
    const err = classifyFailure({ engine: 'yt-dlp', stderr, exitCode: 1 });
    assert.equal(err.code, code, stderr);
    assert.ok(err.userMessage.length > 0);
    assert.equal(err.code in ERROR_DEFS, true);
  }
});

test('classifyFailure handles timeouts, spawn errors, empty success and unknown errors', () => {
  assert.equal(classifyFailure({ timedOut: true, stderr: 'x' }).code, 'TIMEOUT');
  assert.equal(classifyFailure({ timedOut: true, stderr: 'x' }).retryable, true);
  const enoent = Object.assign(new Error('spawn yt-dlp ENOENT'), { code: 'ENOENT' });
  assert.equal(classifyFailure({ spawnError: enoent }).code, 'TOOL_MISSING');
  assert.equal(classifyFailure({ stderr: '', exitCode: 0 }).code, 'NO_FILES');
  const unknown = classifyFailure({ stderr: 'something totally weird happened', exitCode: 1 });
  assert.equal(unknown.code, 'EXTRACTOR_ERROR');
  assert.equal(unknown.retryable, true);
  assert.equal(classifyFailure({ stderr: 'Sign in to confirm', exitCode: 1 }).retryable, false);
});

test('AppError and appErrorFrom wrap errors preserving code and type', () => {
  const e = new AppError('FILE_TOO_LARGE');
  assert.equal(e.type, 'user');
  assert.equal(e.retryable, false);
  assert.ok(e.message.length > 0);
  const wrapped = appErrorFrom(e);
  assert.equal(wrapped, e);
  const internal = appErrorFrom(new Error('boom'));
  assert.equal(internal.code, 'INTERNAL');
  assert.equal(internal.retryable, true);
});

test('RateLimiter enforces cooldown, sliding window, temp blocks and prune', () => {
  const limiter = new RateLimiter();
  try {
    const opts = { limit: 2, windowMs: 60_000, cooldownMs: 1000 };
    assert.equal(limiter.check(1, opts).allowed, true);
    const cooldown = limiter.check(1, opts);
    assert.equal(cooldown.allowed, false);
    assert.equal(cooldown.reason, 'cooldown');
    // Simulate time passing by resetting lastAttempt & timestamps in memory.
    const win = limiter.windows.get(1);
    win.lastAttempt = Date.now() - 5000;
    assert.equal(limiter.check(1, opts).allowed, true);
    win.lastAttempt = Date.now() - 5000;
    const third = limiter.check(1, opts);
    assert.equal(third.allowed, false);
    assert.equal(third.reason, 'rate_limit');
    assert.ok(third.retryAfterMs > 0);

    const v1 = limiter.recordViolation(99, { maxViolations: 2 });
    assert.equal(v1.blocked, false);
    const v2 = limiter.recordViolation(99, { maxViolations: 2 });
    assert.equal(v2.blocked, true);
    assert.ok(limiter.isTempBlocked(99) > Date.now());
    assert.equal(limiter.check(99, { limit: 100, windowMs: 60_000 }).reason, 'temp_block');
    limiter.unblock(99);
    assert.equal(limiter.isTempBlocked(99), 0);
    assert.equal(limiter.check(99, { limit: 100, windowMs: 60_000 }).allowed, true);
  } finally {
    limiter.stop();
  }
});

test('time/format utilities behave as expected', () => {
  const ts = Date.UTC(2026, 11, 22, 21, 30); // 2026-12-23 00:30 in Asia/Riyadh (UTC+3)
  assert.equal(dayKey(ts, 'Asia/Riyadh'), '2026-12-23');
  assert.equal(dayKey(ts, 'UTC'), '2026-12-22');
  assert.equal(isValidTimeZone('Asia/Riyadh'), true);
  assert.equal(isValidTimeZone('Not/AZone'), false);
  assert.equal(sha256Hex('abc').length, 64);
  assert.equal(escapeHtml('<b>&"'), '&lt;b&gt;&amp;"');
  assert.equal(formatBytes(1024), '1.0 KB');
  assert.equal(formatDuration(65), '1:05');
  assert.equal(formatDuration(3661), '1:01:01');
  assert.equal(truncate('hello world', 8), 'hello w…');
  assert.equal(progressBar(50, 10), '█████░░░░░');
});

test('compareVersions orders release versions', () => {
  assert.equal(compareVersions('2026.12.12', '2026.12.12'), 0);
  assert.equal(compareVersions('2026.12.12', '2026.12.11'), 1);
  assert.equal(compareVersions('2026.12.9', '2026.12.12'), -1);
  assert.equal(compareVersions('v1.32.23', '1.32.22'), 1);
  assert.equal(compareVersions('2.9.10', '2.10.0'), -1);
  assert.equal(compareVersions('2026.12.12', '2026.12.12.1'), -1);
});
