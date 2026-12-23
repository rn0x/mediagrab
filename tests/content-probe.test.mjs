import test from 'node:test';
import assert from 'node:assert/strict';
import { openDatabase } from '../src/db/database.mjs';
import { createPendingRequest, getPendingRequest, requestSupportsMode } from '../src/core/requests.mjs';
import { AppError } from '../src/core/errors.mjs';
import {
  unknownProbe,
  summarizeProbe,
  parseGalleryDlProbe,
  parseGalleryDlQueuedUrls,
  parseYtDlpProbe,
} from '../src/download/probe.mjs';
import {
  parseSnapchatTarget,
  parseSnapchatHtml,
  decodeNextFlight,
} from '../src/download/snapchat.mjs';
import { selectDownloadFailure } from '../src/download/dispatcher.mjs';
import { audioAvailability } from '../src/services/worker.mjs';
import { setBotProfile, BOT_NAME, BOT_DESCRIPTION, BOT_SHORT_DESCRIPTION } from '../src/bot/bot.mjs';
import * as texts from '../src/bot/texts.mjs';
import * as kb from '../src/bot/keyboards.mjs';

const quota = {
  used: 1,
  limit: 5,
  remaining: 4,
  subscribed: false,
  membership: { ok: true, missing: [], chats: [] },
  settings: { freeDailyQuota: 5, subscribedDailyQuota: 50 },
};

function flightPage(...objects) {
  const flight = objects.map((o) => JSON.stringify(o)).join('');
  // Each chunk is a JS string literal, matching Snapchat's RSC stream format.
  return `<html><head></head><body><script>self.__next_f.push([1,${JSON.stringify(flight)}])</script></body></html>`;
}

test('summarizeProbe detects photo/video/mixed/audio and audio availability', () => {
  const photo = summarizeProbe({ photoCount: 1, hasAudio: true, source: 'test' });
  assert.equal(photo.kind, 'photo');
  assert.equal(photo.hasAudio, false, 'photo-only content never reports audio');
  assert.equal(photo.itemCount, 1);

  const photos = summarizeProbe({ photoCount: 6, hasAudio: false });
  assert.equal(photos.kind, 'photo');
  assert.equal(photos.photoCount, 6);
  assert.equal(photos.ok, true);

  const video = summarizeProbe({ videoCount: 1, hasAudio: true });
  assert.equal(video.kind, 'video');
  assert.equal(video.hasAudio, true);

  const silentVideo = summarizeProbe({ videoCount: 1, hasAudio: false });
  assert.equal(silentVideo.kind, 'video');
  assert.equal(silentVideo.hasAudio, false);

  const mixed = summarizeProbe({ photoCount: 2, videoCount: 1, hasAudio: true });
  assert.equal(mixed.kind, 'mixed');
  assert.equal(mixed.itemCount, 3);

  const audio = summarizeProbe({ audioCount: 1, hasAudio: true });
  assert.equal(audio.kind, 'audio');
  assert.equal(audio.hasAudio, true);

  const unk = summarizeProbe({});
  assert.equal(unk.kind, 'unknown');
  assert.equal(unk.ok, false);
  assert.deepEqual(unknownProbe(), { ok: false, kind: 'unknown', hasAudio: null, photoCount: 0, videoCount: 0, audioCount: 0, itemCount: 0, source: null });
});

test('parseGalleryDlProbe detects photo-only, mixed and video entries', () => {
  const photoOnly = JSON.stringify([
    [2, { category: 'instagram', description: '#tag' }],
    [3, 'https://cdn.example/a.webp?x=1', { extension: 'webp' }],
  ]);
  const p = parseGalleryDlProbe(photoOnly);
  assert.equal(p.kind, 'photo');
  assert.equal(p.photoCount, 1);
  assert.equal(p.videoCount, 0);
  assert.equal(p.hasAudio, false);

  const mixed = JSON.stringify([
    [3, 'https://cdn.example/a.jpg', { extension: 'jpg' }],
    [3, 'https://cdn.example/b.mp4', { extension: 'mp4' }],
  ]);
  const m = parseGalleryDlProbe(mixed);
  assert.equal(m.kind, 'mixed');
  assert.equal(m.photoCount, 1);
  assert.equal(m.videoCount, 1);
  assert.equal(m.hasAudio, true);

  const video = JSON.stringify([[3, 'https://cdn.example/c.mp4?x=1', {}]]);
  const v = parseGalleryDlProbe(video);
  assert.equal(v.kind, 'video');
  assert.equal(v.videoCount, 1);
  assert.equal(v.hasAudio, true);

  const errors = JSON.stringify([[-1, { error: 'JSONDecodeError' }]]);
  assert.equal(parseGalleryDlProbe(errors), null);
  assert.equal(parseGalleryDlProbe('not json'), null);

  // Instagram /share/ links emit a gallery-dl Queue message with the resolved post URL.
  const queuedOut = JSON.stringify([[6, 'https://www.instagram.com/p/DYOvxNcAR15/?jplx=abc', { category: 'instagram', subcategory: 'share' }]]);
  assert.equal(parseGalleryDlProbe(queuedOut), null);
  assert.deepEqual(parseGalleryDlQueuedUrls(queuedOut), ['https://www.instagram.com/p/DYOvxNcAR15/?jplx=abc']);
  assert.deepEqual(parseGalleryDlQueuedUrls('not json'), []);
  assert.deepEqual(parseGalleryDlQueuedUrls(photoOnly), []);
});

test('parseYtDlpProbe detects photo-only, video audio, silent video, mixed and audio', () => {
  const photo = parseYtDlpProbe({ _type: 'playlist', entries: [{ ext: 'jpg' }, { ext: 'webp' }] });
  assert.equal(photo.kind, 'photo');
  assert.equal(photo.photoCount, 2);
  assert.equal(photo.hasAudio, false);

  const video = parseYtDlpProbe({
    ext: 'mp4',
    formats: [
      { vcodec: 'h264', acodec: 'aac' },
      { vcodec: 'none', acodec: 'mp4a' },
    ],
  });
  assert.equal(video.kind, 'video');
  assert.equal(video.hasAudio, true);

  const silent = parseYtDlpProbe({ ext: 'mp4', formats: [{ vcodec: 'h264', acodec: 'none' }] });
  assert.equal(silent.kind, 'video');
  assert.equal(silent.hasAudio, false);

  const mixed = parseYtDlpProbe({
    _type: 'playlist',
    entries: [{ ext: 'jpg' }, { ext: 'mp4', formats: [{ vcodec: 'h264', acodec: 'aac' }] }],
  });
  assert.equal(mixed.kind, 'mixed');
  assert.equal(mixed.hasAudio, true);

  const audioOnly = parseYtDlpProbe({ ext: 'mp3', formats: [{ vcodec: 'none', acodec: 'mp3' }] });
  assert.equal(audioOnly.kind, 'audio');
  assert.equal(audioOnly.hasAudio, true);

  // Video entries whose page info lacks codec details stay "unknown" rather than falsely silent.
  const unknownAudio = parseYtDlpProbe({ ext: 'mp4' });
  assert.equal(unknownAudio.kind, 'video');
  assert.equal(unknownAudio.hasAudio, null);

  assert.equal(parseYtDlpProbe({}), null);
  assert.equal(parseYtDlpProbe(null), null);
});

test('parseSnapchatTarget handles all Snapchat public content link shapes', () => {
  assert.deepEqual(parseSnapchatTarget('https://www.snapchat.com/spotlight/W7_abc'), { type: 'spotlight', user: null, id: 'W7_abc' });
  assert.deepEqual(parseSnapchatTarget('https://www.snapchat.com/@nasa/spotlight/W7_abc'), { type: 'spotlight', user: 'nasa', id: 'W7_abc' });
  assert.deepEqual(parseSnapchatTarget('https://www.snapchat.com/@nasa/highlight/h1'), { type: 'highlight', user: 'nasa', id: 'h1' });
  assert.deepEqual(parseSnapchatTarget('https://www.snapchat.com/@nasa/stories'), { type: 'stories', user: 'nasa', id: null });
  assert.deepEqual(parseSnapchatTarget('https://www.snapchat.com/@nasa/snap123'), { type: 'story', user: 'nasa', id: 'snap123' });
  assert.deepEqual(parseSnapchatTarget('https://story.snapchat.com/s/nasa/snap123'), { type: 'story', user: 'nasa', id: 'snap123' });
  assert.deepEqual(parseSnapchatTarget('https://t.snapchat.com/abc123'), { type: 'short', user: null, id: null });
  assert.deepEqual(parseSnapchatTarget('https://www.snapchat.com/@nasa'), { type: 'profile', user: 'nasa', id: null });
});

test('parseSnapchatHtml parses RSC spotlight, highlight, story sequence and og:video fallback', () => {
  const spotlightHtml = flightPage(
    { playback: { kind: 'spotlight', video: { id: 'W7_abc', postingUsername: 'nasa', creatorName: 'NASA', videoUrl: 'https://cdn.example/v.mp4?a=1&b=2' } } },
  );
  const sp = parseSnapchatHtml(spotlightHtml, { url: 'https://www.snapchat.com/@nasa/spotlight/W7_abc' });
  assert.equal(sp.target.type, 'spotlight');
  assert.deepEqual(sp.items, [{ kind: 'video', id: 'W7_abc', src: 'https://cdn.example/v.mp4?a=1&b=2' }]);
  assert.equal(sp.title, 'NASA');
  assert.equal(sp.uploader, 'nasa');

  const highlightHtml = flightPage({
    children: {
      storyId: 'h1',
      sequence: {
        items: [
          { kind: 'image', id: 'i1', src: 'https://cdn.example/i1.webp' },
          { kind: 'video', id: 'v1', src: 'https://cdn.example/v1.mp4' },
        ],
      },
    },
  });
  const hl = parseSnapchatHtml(highlightHtml, { url: 'https://www.snapchat.com/@nasa/highlight/h1' });
  assert.equal(hl.items.length, 2);
  assert.equal(hl.items[0].kind, 'image');
  assert.equal(hl.items[1].kind, 'video');

  const storyHtml = flightPage(
    {
      playback: {
        kind: 'story',
        sequence: {
          items: [
            { kind: 'video', id: 'snap1', src: 'https://cdn.example/s1.mp4' },
            { kind: 'image', id: 'snap2', src: 'https://cdn.example/s2.jpg' },
          ],
        },
      },
    },
    { playback: { kind: 'story', sequence: { items: [{ kind: 'image', id: 'other', src: 'https://cdn.example/other.jpg' }] } } },
  );
  const single = parseSnapchatHtml(storyHtml, { url: 'https://www.snapchat.com/@nasa/snap1' });
  assert.deepEqual(single.items, [{ kind: 'video', id: 'snap1', src: 'https://cdn.example/s1.mp4' }]);
  const singlePhoto = parseSnapchatHtml(storyHtml, { url: 'https://story.snapchat.com/s/nasa/snap2' });
  assert.deepEqual(singlePhoto.items, [{ kind: 'image', id: 'snap2', src: 'https://cdn.example/s2.jpg' }]);
  const stories = parseSnapchatHtml(storyHtml, { url: 'https://www.snapchat.com/@nasa/stories' });
  assert.equal(stories.items.length, 2);

  // Old-style / exact spotlight pages without RSC still work through og:video.
  const ogHtml = `<html><head>
    <meta content="Video CDN" property="og:title">
    <meta property="og:description" content="A &amp; B caption">
    <meta property="og:video" content="https://cdn.example/og.mp4?x=1&amp;y=2">
    <meta property="og:video:secure_url" content="https://cdn.example/og-secure.mp4?x=1&amp;y=2">
  </head></html>`;
  const og = parseSnapchatHtml(ogHtml, { url: 'https://www.snapchat.com/spotlight/abc' });
  assert.equal(og.items.length, 1);
  assert.equal(og.items[0].src, 'https://cdn.example/og-secure.mp4?x=1&y=2');
  assert.equal(og.description, 'A & B caption');

  assert.ok(decodeNextFlight(storyHtml).includes('snap1'));
});

test('pending requests store probe fields and enforce audio availability', () => {
  const db = openDatabase(':memory:');
  const cols = db.all('PRAGMA table_info(pending_requests)').map((c) => c.name);
  assert.ok(cols.includes('media_kind'));
  assert.ok(cols.includes('has_audio'));
  assert.ok(cols.includes('item_count'));

  const photoId = createPendingRequest(db, {
    userId: 1,
    chatId: 1,
    url: 'https://www.instagram.com/p/X/',
    normalizedUrl: 'https://www.instagram.com/p/X/',
    platform: 'instagram',
    mediaKind: 'photo',
    hasAudio: false,
    itemCount: 1,
  });
  const photoReq = getPendingRequest(db, photoId);
  assert.equal(photoReq.media_kind, 'photo');
  assert.equal(photoReq.has_audio, 0);
  assert.equal(photoReq.item_count, 1);
  assert.equal(requestSupportsMode(photoReq, 'audio'), false);
  assert.equal(requestSupportsMode(photoReq, 'video'), true);

  const videoId = createPendingRequest(db, {
    userId: 1,
    chatId: 1,
    url: 'https://www.tiktok.com/@u/video/1',
    normalizedUrl: 'https://www.tiktok.com/@u/video/1',
    platform: 'tiktok',
    mediaKind: 'video',
    hasAudio: true,
    itemCount: 1,
  });
  const videoReq = getPendingRequest(db, videoId);
  assert.equal(videoReq.has_audio, 1);
  assert.equal(requestSupportsMode(videoReq, 'audio'), true);

  // Old/unknown requests (null) keep the previous behavior (both buttons allowed).
  const unknownId = createPendingRequest(db, {
    userId: 1,
    chatId: 1,
    url: 'https://example.com/v/1',
    normalizedUrl: 'https://example.com/v/1',
    platform: 'generic',
  });
  const unknownReq = getPendingRequest(db, unknownId);
  assert.equal(unknownReq.media_kind, null);
  assert.equal(unknownReq.has_audio, null);
  assert.equal(requestSupportsMode(unknownReq, 'audio'), true);
  assert.equal(requestSupportsMode(null, 'audio'), false);
});

test('link card text and keyboard adapt to probed content type and audio availability', () => {
  const photo = summarizeProbe({ photoCount: 1, hasAudio: false, source: 'test' });
  const photoText = texts.linkCardText('ar', { platformName: 'إنستقرام', url: 'https://www.instagram.com/p/X/', quota, probe: photo });
  assert.match(photoText, /نوع المحتوى: <b>صورة<\/b>/);
  assert.match(photoText, /الصوت: <b>غير متوفر<\/b>/);
  assert.equal(photoText.includes('تحميل الصوت'), false);
  const photoKb = kb.linkCardKeyboard('ar', 'req1', photo).inline_keyboard.flat();
  assert.equal(photoKb.some((b) => String(b.callback_data).includes(':audio')), false);
  assert.equal(photoKb.find((b) => b.callback_data === 'go:req1:video').text, 'تحميل الصورة');
  assert.equal(photoKb.find((b) => b.callback_data === 'no:req1').text, 'إلغاء');

  const photos = summarizeProbe({ photoCount: 6, hasAudio: false });
  const photosKb = kb.linkCardKeyboard('ar', 'req2', photos).inline_keyboard.flat();
  assert.equal(photosKb.find((b) => b.callback_data === 'go:req2:video').text, 'تحميل الصور (6)');
  assert.equal(photosKb.some((b) => String(b.callback_data).includes(':audio')), false);
  const photosText = texts.linkCardText('ar', { platformName: 'إنستقرام', url: 'https://i/p/X', quota, probe: photos });
  assert.match(photosText, /صور \(6\)/);

  const silentVideo = summarizeProbe({ videoCount: 1, hasAudio: false });
  const silentText = texts.linkCardText('en', { platformName: 'Instagram', url: 'https://i/reel/X', quota, probe: silentVideo });
  assert.match(silentText, /Content type: <b>Video<\/b>/);
  assert.match(silentText, /Audio: <b>Not available<\/b>/);
  const silentKb = kb.linkCardKeyboard('en', 'req3', silentVideo).inline_keyboard.flat();
  assert.equal(silentKb.some((b) => String(b.callback_data).includes(':audio')), false);
  assert.equal(silentKb.find((b) => b.callback_data === 'go:req3:video').text, 'Download video');

  const video = summarizeProbe({ videoCount: 1, hasAudio: true });
  const videoKb = kb.linkCardKeyboard('ar', 'req4', video).inline_keyboard.flat();
  assert.equal(videoKb.find((b) => b.callback_data === 'go:req4:video').text, 'تحميل الفيديو');
  assert.equal(videoKb.find((b) => b.callback_data === 'go:req4:audio').text, 'تحميل الصوت فقط');

  const mixed = summarizeProbe({ photoCount: 2, videoCount: 1, hasAudio: true });
  const mixedKb = kb.linkCardKeyboard('en', 'req5', mixed).inline_keyboard.flat();
  assert.equal(mixedKb.find((b) => b.callback_data === 'go:req5:video').text, 'Download photos & videos (3)');
  assert.equal(mixedKb.some((b) => b.callback_data === 'go:req5:audio'), true);
  assert.equal(/[\p{Extended_Pictographic}]/u.test(JSON.stringify([photoKb, photosKb, silentKb, videoKb, mixedKb])), false);

  // Unknown probe keeps the classic two-button fallback and omits speculative content lines.
  const unknownText = texts.linkCardText('ar', { platformName: 'موقع آخر', url: 'https://example.com/v/1', quota, probe: unknownProbe() });
  assert.equal(unknownText.includes('نوع المحتوى'), false);
  const unknownKb = kb.linkCardKeyboard('ar', 'req6', unknownProbe()).inline_keyboard.flat();
  assert.equal(unknownKb.some((b) => b.callback_data === 'go:req6:video'), true);
  assert.equal(unknownKb.some((b) => b.callback_data === 'go:req6:audio'), true);
});

test('selectDownloadFailure prefers NO_AUDIO for audio mode on photo-only content', () => {
  const ytNoMedia = new AppError('NO_MEDIA', { engine: 'yt-dlp', raw: 'No video formats found' });
  const galleryNoAudio = new AppError('NO_AUDIO', { engine: 'gallery-dl', raw: 'no video' });
  const chosen = selectDownloadFailure([ytNoMedia, galleryNoAudio], 'audio');
  assert.equal(chosen.code, 'NO_AUDIO');
  assert.equal(chosen.engine, 'gallery-dl');

  const onlyNoMedia = selectDownloadFailure([ytNoMedia], 'audio');
  assert.equal(onlyNoMedia.code, 'NO_AUDIO');
  assert.equal(onlyNoMedia.engine, 'yt-dlp');

  const fallbackNoise = new AppError('UNSUPPORTED_URL', { engine: 'yt-dlp' });
  const realNoMedia = new AppError('NO_MEDIA', { engine: 'gallery-dl' });
  assert.equal(selectDownloadFailure([fallbackNoise, realNoMedia], 'video').code, 'NO_MEDIA');
  assert.equal(selectDownloadFailure([new AppError('NO_FILES', { engine: 'x' })], 'video').code, 'NO_FILES');
});

test('audioAvailability uses probed codecs to hide useless audio toggles', () => {
  assert.equal(audioAvailability([{ kind: 'photo' }]), false);
  assert.equal(audioAvailability([{ kind: 'video', audioCodec: 'aac' }]), true);
  assert.equal(audioAvailability([{ kind: 'video', audioCodec: null }]), false);
  assert.equal(audioAvailability([{ kind: 'video' }]), null);
  assert.equal(audioAvailability([{ kind: 'audio' }, { kind: 'video', audioCodec: null }]), true);
});

test('setBotProfile syncs SEO name, short description and description for default and every locale', async () => {
  const calls = [];
  const warnings = [];
  const api = {
    setMyName: async (...args) => calls.push(['name', ...args]),
    setMyShortDescription: async (...args) => calls.push(['short', ...args]),
    setMyDescription: async (...args) => calls.push(['desc', ...args]),
  };
  await setBotProfile({ api }, { warn: (msg, meta) => warnings.push({ msg, meta }) });
  assert.equal(warnings.length, 0);

  const names = calls.filter((c) => c[0] === 'name');
  const shorts = calls.filter((c) => c[0] === 'short');
  const descs = calls.filter((c) => c[0] === 'desc');
  assert.ok(names.length >= 5, 'default + ar/en/ru/zh');
  assert.ok(shorts.length >= 5, 'default + ar/en/ru/zh');
  assert.ok(descs.length >= 5);
  assert.equal(names[0][1], BOT_NAME);
  assert.equal(names[0][2], undefined, 'first call sets the default profile text');
  assert.equal(shorts[0][1], BOT_SHORT_DESCRIPTION);
  assert.equal(descs[0][1], BOT_DESCRIPTION);
  assert.ok(names.some((c) => c[2]?.language_code === 'ar'));
  assert.ok(shorts.some((c) => c[2]?.language_code === 'ar'));
  assert.ok(descs.some((c) => c[2]?.language_code === 'en'));
  for (const c of names) assert.equal(c[1], BOT_NAME);
  for (const c of shorts) assert.equal(c[1], BOT_SHORT_DESCRIPTION);
  for (const c of descs) assert.equal(c[1], BOT_DESCRIPTION);
  assert.equal(/(GrabNest|MediaGrab)/i.test(`${BOT_NAME}\n${BOT_SHORT_DESCRIPTION}\n${BOT_DESCRIPTION}`), false);
  assert.equal(/[\p{Extended_Pictographic}]/u.test(`${BOT_NAME}\n${BOT_SHORT_DESCRIPTION}\n${BOT_DESCRIPTION}`), false);
  assert.ok(BOT_NAME.length <= 64);
  assert.ok(BOT_SHORT_DESCRIPTION.length <= 120);
  assert.ok(BOT_DESCRIPTION.length <= 512);
  assert.match(BOT_NAME, /Downloader/);
  assert.match(BOT_NAME, /YouTube/);
  assert.match(BOT_DESCRIPTION, /How to use/);
  assert.match(BOT_DESCRIPTION, /بوت تحميل/);

  // Profile sync failures are logged, never thrown into startup.
  const warned = [];
  await setBotProfile(
    {
      api: {
        setMyName: async () => {},
        setMyShortDescription: async () => {
          throw new Error('api down');
        },
        setMyDescription: async () => {},
      },
    },
    { warn: (msg, meta) => warned.push({ msg, meta }) },
  );
  assert.equal(warned.length, 1);
});
