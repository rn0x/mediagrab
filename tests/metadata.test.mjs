import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fsp from 'node:fs/promises';
import { readMetadata, buildDescriptionMessage, normalizePostMeta } from '../src/download/deliver.mjs';
import { parseTikTokPostUrl, tiktokVideoVariantUrl } from '../src/download/tiktok.mjs';
import { openDatabase } from '../src/db/database.mjs';
import { MediaCache } from '../src/core/cache.mjs';

test('readMetadata reads title/uploader/description for yt-dlp and gallery-dl sidecars', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'gn-meta-'));
  try {
    const ytFile = path.join(tmp, 'video.info.json');
    await fsp.writeFile(
      ytFile,
      JSON.stringify({
        title: 'My YouTube video',
        uploader: 'Channel Name',
        description: 'Full description line 1\nline 2',
        duration: 123,
      }),
    );
    const meta = await readMetadata([ytFile]);
    assert.equal(meta.title, 'My YouTube video');
    assert.equal(meta.uploader, 'Channel Name');
    assert.equal(meta.description, 'Full description line 1\nline 2');
    assert.equal(meta.duration, 123);

    const igFile = path.join(tmp, 'post.json');
    await fsp.writeFile(
      igFile,
      JSON.stringify({
        username: 'someuser',
        caption: 'Instagram caption with #hashtags',
        title: 'Should not treat caption as title',
      }),
    );
    const ig = await readMetadata([igFile]);
    assert.equal(ig.uploader, 'someuser');
    assert.equal(ig.description, 'Instagram caption with #hashtags');
    assert.equal(ig.title, 'Should not treat caption as title');

    const pinFile = path.join(tmp, 'pin.json');
    await fsp.writeFile(pinFile, JSON.stringify({ user: { username: 'pinner' }, desc: 'Pinterest pin description' }));
    const pin = await readMetadata([pinFile]);
    assert.equal(pin.uploader, 'pinner');
    assert.equal(pin.description, 'Pinterest pin description');
    assert.equal(pin.title, null);

    const ttPhoto = path.join(tmp, 'tiktok.info.json');
    await fsp.writeFile(
      ttPhoto,
      JSON.stringify({ title: 'TikTok caption', description: 'TikTok caption', uploader: 'r2n.0x' }),
    );
    const tt = await readMetadata([ttPhoto]);
    assert.equal(tt.title, 'TikTok caption');
    assert.equal(tt.description, 'TikTok caption');
    assert.equal(tt.uploader, 'r2n.0x');

    // Malformed / non-json / oversized files are ignored safely.
    const bad = path.join(tmp, 'bad.json');
    await fsp.writeFile(bad, '{not valid');
    const ignore = await readMetadata([bad, path.join(tmp, 'missing.json'), null]);
    assert.equal(ignore.title, null);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('buildDescriptionMessage formats, escapes, truncates and skips duplicates', () => {
  assert.equal(buildDescriptionMessage('ar', ''), null);
  assert.equal(buildDescriptionMessage('ar', '   '), null);
  assert.equal(buildDescriptionMessage('en', 'Same title', 'Same title'), null);

  const ar = buildDescriptionMessage('ar', 'وصف المنشور <b>مهم</b> & مفيد');
  assert.ok(ar.startsWith('<b>الوصف</b>\n'));
  assert.ok(ar.includes('&lt;b&gt;مهم&lt;/b&gt; &amp; مفيد'));

  const en = buildDescriptionMessage('en', 'Hello world');
  assert.equal(en, '<b>Description</b>\nHello world');
  const ru = buildDescriptionMessage('ru', 'Привет');
  assert.ok(ru.startsWith('<b>Описание</b>\n'));
  const zh = buildDescriptionMessage('zh', '你好');
  assert.ok(zh.startsWith('<b>描述</b>\n'));

  const long = 'a'.repeat(10000);
  const truncated = buildDescriptionMessage('en', long);
  assert.ok(truncated.length <= 4096, `message too long: ${truncated.length}`);
  assert.ok(truncated.endsWith('…'));
  assert.ok(truncated.length > 3000);

  // Entities-heavy text still respects Telegram's limit.
  const entities = '&'.repeat(5000);
  const escaped = buildDescriptionMessage('en', entities);
  assert.ok(escaped.length <= 4096, `escaped message too long: ${escaped.length}`);

  // Caption platforms clear the duplicate title in the worker, so equal text is still sent as description.
  const tt = buildDescriptionMessage('ar', 'نص الفيديو', null);
  assert.ok(tt.includes('نص الفيديو'));
});

test('MediaCache stores description + meta_json and findVideoEntry locates fresh video cache', async () => {
  const tmp = await fsp.mkdtemp(path.join(os.tmpdir(), 'gn-cache-meta-'));
  const db = openDatabase(':memory:');
  const cache = new MediaCache({ db, filesDir: tmp, logger: { warn() {}, info() {} } });
  try {
    const now = Date.now();
    const key = 'v'.repeat(64);
    cache.save({
      cacheKey: key,
      url: 'https://www.tiktok.com/@u/video/1',
      normalizedUrl: 'https://www.tiktok.com/@u/video/1',
      platform: 'tiktok',
      mode: 'video',
      mediaType: 'video',
      items: [{ kind: 'video', send_type: 'video', file_id: 'F', local_name: 'v.mp4', size: 10 }],
      caption: '<b>t</b>',
      description: '<b>الوصف</b>\nنص',
      metaJson: JSON.stringify({ title: 't', uploader: 'u', description: 'نص' }),
      hasVideo: true,
      hasAudio: true,
      counts: { videos: 1, photos: 0, audios: 0 },
      totalBytes: 10,
      ttlHours: 24,
      now,
    });
    const entry = cache.get(key, now + 1000);
    assert.equal(entry.description, '<b>الوصف</b>\nنص');
    assert.equal(JSON.parse(entry.meta_json).uploader, 'u');
    const video = cache.findVideoEntry('tiktok', 'https://www.tiktok.com/@u/video/1', now + 1000);
    assert.ok(video);
    assert.equal(video.cache_key, key);
    assert.equal(video.items.length, 1);
    // Expired or different URL entries are not returned.
    assert.equal(cache.findVideoEntry('tiktok', 'https://www.tiktok.com/@u/video/1', now + 24 * 3600_000 + 1), null);
    assert.equal(cache.findVideoEntry('tiktok', 'https://www.tiktok.com/@u/video/2', now + 1000), null);
    assert.equal(cache.findVideoEntry('youtube', 'https://www.tiktok.com/@u/video/1', now + 1000), null);

    // Audio entries are not considered video sources.
    const audioKey = 'a'.repeat(64);
    cache.save({
      cacheKey: audioKey,
      url: 'https://www.tiktok.com/@u/video/2',
      normalizedUrl: 'https://www.tiktok.com/@u/video/2',
      platform: 'tiktok',
      mode: 'audio',
      mediaType: 'audio',
      items: [{ kind: 'audio', send_type: 'audio', file_id: 'A', local_name: 'a.mp3', size: 5 }],
      caption: '<b>a</b>',
      hasVideo: false,
      hasAudio: true,
      counts: { videos: 0, photos: 0, audios: 1 },
      totalBytes: 5,
      ttlHours: 24,
      now,
    });
    assert.equal(cache.findVideoEntry('tiktok', 'https://www.tiktok.com/@u/video/2', now + 1000), null);
  } finally {
    await fsp.rm(tmp, { recursive: true, force: true });
  }
});

test('normalizePostMeta handles caption-style platforms and keeps description sendable', () => {
  // TikTok/Instagram: caption doubles as title → title cleared, description kept and message generated.
  const tt = normalizePostMeta('tiktok', { title: 'نص الفيديو', description: 'نص الفيديو', uploader: 'u' });
  assert.equal(tt.title, null);
  assert.equal(tt.description, 'نص الفيديو');
  assert.equal(tt.uploader, 'u');
  assert.ok(buildDescriptionMessage('ar', tt.description, tt.title).includes('نص الفيديو'));

  // Missing description on caption platform falls back to the title.
  const ig = normalizePostMeta('instagram', { title: 'IG caption', description: null });
  assert.equal(ig.description, 'IG caption');
  assert.equal(ig.title, null);

  // YouTube keeps its title and sends a different description separately.
  const yt = normalizePostMeta('youtube', { title: 'Video title', description: 'Full description' });
  assert.equal(yt.title, 'Video title');
  assert.equal(yt.description, 'Full description');
  assert.ok(buildDescriptionMessage('en', yt.description, yt.title).includes('Full description'));

  // Unknown/missing metadata is safe.
  assert.deepEqual(normalizePostMeta('generic', null), { title: null, uploader: null, description: null, duration: null });
});

test('TikTok URL parsing helpers', () => {
  const p = parseTikTokPostUrl('https://www.tiktok.com/@r2n.0x/photo/7713442677676641556?x=1');
  assert.deepEqual(p, { user: 'r2n.0x', type: 'photo', id: '7713442677676641556' });
  assert.equal(parseTikTokPostUrl('https://www.tiktok.com/@user/video/123').type, 'video');
  assert.equal(parseTikTokPostUrl('https://www.tiktok.com/@user'), null);
  assert.equal(parseTikTokPostUrl('not a url'), null);
  assert.equal(
    tiktokVideoVariantUrl('https://www.tiktok.com/@r2n.0x/photo/7713442677676641556'),
    'https://www.tiktok.com/@r2n.0x/video/7713442677676641556',
  );
});
