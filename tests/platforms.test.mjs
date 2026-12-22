import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractUrls,
  detectPlatform,
  canonicalizeUrl,
  analyzeLink,
  getDownloadPlan,
  buildCacheKey,
  isPrivateHost,
  needsResolution,
} from '../src/core/platforms.mjs';

test('extractUrls finds http(s) links, bare domains, strips trailing punctuation and dedupes', () => {
  const text = 'شاهد هذا https://www.youtube.com/watch?v=abc12345678. وجرب tiktok.com/@user/video/1234567890، وأيضاً https://youtu.be/abc12345678';
  const urls = extractUrls(text);
  assert.equal(urls.length, 3);
  assert.ok(urls[0].startsWith('https://www.youtube.com/watch?v=abc12345678'));
  assert.ok(urls[1].startsWith('https://tiktok.com/@user/video/1234567890'));
  assert.ok(urls[2].startsWith('https://youtu.be/abc12345678'));
});

test('extractUrls returns empty array when there is no link', () => {
  assert.deepEqual(extractUrls('مرحبا كيف حالك'), []);
  assert.deepEqual(extractUrls(''), []);
});

test('detectPlatform recognizes all supported platforms and short domains', () => {
  const cases = [
    ['https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'youtube'],
    ['https://youtu.be/dQw4w9WgXcQ', 'youtube'],
    ['https://www.youtube.com/shorts/dQw4w9WgXcQ', 'youtube'],
    ['https://vm.tiktok.com/ZMabcdef/', 'tiktok'],
    ['https://www.tiktok.com/@user/photo/1234567890', 'tiktok'],
    ['https://www.instagram.com/reel/ABC123/?igsh=xyz', 'instagram'],
    ['https://instagr.am/p/ABC123/', 'instagram'],
    ['https://fb.watch/abcDEF/', 'facebook'],
    ['https://www.facebook.com/share/r/12345/', 'facebook'],
    ['https://pin.it/abc123', 'pinterest'],
    ['https://www.pinterest.com/pin/123456/', 'pinterest'],
    ['https://www.snapchat.com/spotlight/W7_abc', 'snapchat'],
    ['https://www.snapchat.com/t/abc123', 'snapchat'],
    ['https://x.com/user/status/1234567890?s=20', 'twitter'],
    ['https://twitter.com/user/status/1234567890', 'twitter'],
    ['https://t.co/abc123', 'twitter'],
    ['https://fxtwitter.com/user/status/1234567890', 'twitter'],
    ['https://example.com/video/1', 'generic'],
  ];
  for (const [url, expected] of cases) {
    assert.equal(detectPlatform(url), expected, url);
  }
});

test('isPrivateHost blocks localhost and private IPs', () => {
  for (const host of ['localhost', '127.0.0.1', '10.0.0.5', '192.168.1.1', '172.16.0.1', '169.254.1.1', '::1', 'fd00::1', 'foo.local']) {
    assert.equal(isPrivateHost(host), true, host);
  }
  for (const host of ['8.8.8.8', 'example.com', '172.32.0.1']) {
    assert.equal(isPrivateHost(host), false, host);
  }
});

test('YouTube links are canonicalized to a single watch URL and deduped', () => {
  const urls = [
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PL123&si=abc',
    'https://youtu.be/dQw4w9WgXcQ?si=xyz&t=42',
    'https://m.youtube.com/shorts/dQw4w9WgXcQ',
    'https://www.youtube.com/live/dQw4w9WgXcQ?feature=share',
    'https://music.youtube.com/watch?v=dQw4w9WgXcQ',
  ];
  for (const url of urls) {
    assert.equal(canonicalizeUrl(url), 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', url);
    const analysis = analyzeLink(url);
    assert.equal(analysis.ok, true, url);
    assert.equal(analysis.platform, 'youtube');
    assert.equal(analysis.canonicalUrl, 'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
  }
});

test('YouTube profiles, channels and playlists are rejected as profile links', () => {
  for (const url of [
    'https://www.youtube.com/playlist?list=PL123',
    'https://www.youtube.com/@somechannel',
    'https://www.youtube.com/channel/UC123',
    'https://www.youtube.com/c/name',
    'https://www.youtube.com/',
  ]) {
    const analysis = analyzeLink(url);
    assert.equal(analysis.ok, false, url);
    assert.equal(analysis.code, 'PROFILE_LINK', url);
  }
});

test('TikTok canonicalization strips query and chooses gallery-dl for photo posts', () => {
  const video = analyzeLink('https://www.tiktok.com/@user/video/1234567890123?is_from_webapp=1&sender_device=pc');
  assert.equal(video.ok, true);
  assert.equal(video.canonicalUrl, 'https://www.tiktok.com/@user/video/1234567890123');
  assert.deepEqual(getDownloadPlan('tiktok', video.canonicalUrl, 'video').map((p) => p.engine), ['yt-dlp', 'gallery-dl']);

  const photo = analyzeLink('https://www.tiktok.com/@user/photo/1234567890123?lang=ar');
  assert.equal(photo.ok, true);
  assert.deepEqual(getDownloadPlan('tiktok', photo.canonicalUrl, 'video').map((p) => p.engine), ['tiktok-photos', 'gallery-dl']);

  const profile = analyzeLink('https://www.tiktok.com/@user');
  assert.equal(profile.ok, false);
  assert.equal(profile.code, 'PROFILE_LINK');
});

test('Instagram reels, posts, stories and profiles are routed correctly', () => {
  const reel = analyzeLink('https://www.instagram.com/reels/ABC123/?igsh=tracking');
  assert.equal(reel.ok, true);
  assert.equal(reel.canonicalUrl, 'https://www.instagram.com/reel/ABC123');
  assert.deepEqual(getDownloadPlan('instagram', reel.canonicalUrl, 'video').map((p) => p.engine), ['yt-dlp', 'gallery-dl']);
  assert.deepEqual(getDownloadPlan('instagram', reel.canonicalUrl, 'audio'), [
    { engine: 'yt-dlp', audioFromVideo: true },
    { engine: 'gallery-dl', extractAudio: true },
  ]);

  const post = analyzeLink('https://www.instagram.com/p/XYZ789/?utm_source=ig_web');
  assert.equal(post.ok, true);
  assert.equal(post.canonicalUrl, 'https://www.instagram.com/p/XYZ789');
  assert.deepEqual(getDownloadPlan('instagram', post.canonicalUrl, 'video').map((p) => p.engine), ['gallery-dl', 'yt-dlp']);

  const story = analyzeLink('https://www.instagram.com/stories/user/123456/');
  assert.equal(story.ok, true);
  assert.deepEqual(getDownloadPlan('instagram', story.canonicalUrl, 'video').map((p) => p.engine), ['gallery-dl', 'yt-dlp']);

  assert.equal(analyzeLink('https://www.instagram.com/someuser/').code, 'PROFILE_LINK');
});

test('X/Twitter links are canonicalized and media suffixes removed', () => {
  for (const url of [
    'https://twitter.com/user/status/1234567890?s=20&t=abc',
    'https://x.com/user/status/1234567890/photo/1',
    'https://mobile.twitter.com/user/status/1234567890/video/1',
    'https://fxtwitter.com/user/status/1234567890',
  ]) {
    const analysis = analyzeLink(url);
    assert.equal(analysis.ok, true, url);
    assert.equal(analysis.canonicalUrl, 'https://x.com/user/status/1234567890', url);
    assert.deepEqual(getDownloadPlan('twitter', analysis.canonicalUrl, 'video').map((p) => p.engine), ['gallery-dl', 'yt-dlp']);
  }
  assert.equal(analyzeLink('https://x.com/someuser').code, 'PROFILE_LINK');
  assert.deepEqual(getDownloadPlan('twitter', 'https://t.co/abc', 'video').map((p) => p.engine), ['yt-dlp', 'gallery-dl']);
});

test('Facebook public video links canonicalize and profiles are rejected', () => {
  const watch = analyzeLink('https://www.facebook.com/watch?v=123456789&mibextid=abc');
  assert.equal(watch.ok, true);
  assert.equal(watch.canonicalUrl, 'https://www.facebook.com/watch/?v=123456789');
  assert.deepEqual(getDownloadPlan('facebook', watch.canonicalUrl, 'video').map((p) => p.engine), ['yt-dlp']);

  const reel = analyzeLink('https://m.facebook.com/reel/987654321/?ref=share');
  assert.equal(reel.ok, true);
  assert.equal(reel.canonicalUrl, 'https://www.facebook.com/reel/987654321');

  const short = analyzeLink('https://fb.watch/abcDEF/');
  assert.equal(short.ok, true);
  assert.equal(short.platform, 'facebook');

  assert.equal(analyzeLink('https://www.facebook.com/some.profile').code, 'PROFILE_LINK');
});

test('Pinterest and Snapchat routing', () => {
  const pin = analyzeLink('https://www.pinterest.com/pin/123456789012345/?invite_code=abc');
  assert.equal(pin.ok, true);
  assert.equal(pin.canonicalUrl, 'https://www.pinterest.com/pin/123456789012345/');
  assert.deepEqual(getDownloadPlan('pinterest', pin.canonicalUrl, 'video').map((p) => p.engine), ['gallery-dl', 'yt-dlp']);
  assert.equal(analyzeLink('https://www.pinterest.com/user/board/').code, 'PROFILE_LINK');
  assert.equal(analyzeLink('https://pin.it/abc123').platform, 'pinterest');

  const spotlight = analyzeLink('https://www.snapchat.com/spotlight/W7_abc?share_id=1');
  assert.equal(spotlight.ok, true);
  assert.deepEqual(getDownloadPlan('snapchat', spotlight.canonicalUrl, 'video').map((p) => p.engine), ['snapchat-web', 'gallery-dl']);
  const story = analyzeLink('https://www.snapchat.com/t/abc123');
  assert.equal(story.ok, true);
  assert.deepEqual(getDownloadPlan('snapchat', story.canonicalUrl, 'video').map((p) => p.engine), ['snapchat-web', 'gallery-dl']);
  assert.equal(analyzeLink('https://www.snapchat.com/@someone').code, 'PROFILE_LINK');
  assert.equal(analyzeLink('https://www.snapchat.com/add/someone').code, 'PROFILE_LINK');
  // Creator-scoped Snapchat content links are posts, not profiles.
  const creatorSpotlight = analyzeLink('https://www.snapchat.com/@nasa/spotlight/W7_abc');
  assert.equal(creatorSpotlight.ok, true);
  assert.equal(creatorSpotlight.platform, 'snapchat');
  assert.deepEqual(getDownloadPlan('snapchat', creatorSpotlight.canonicalUrl, 'video').map((p) => p.engine), ['snapchat-web', 'gallery-dl']);
  const highlight = analyzeLink('https://www.snapchat.com/@nasa/highlight/7479819b-d2de-44ff-a394-8db45a27c8d6');
  assert.equal(highlight.ok, true);
  assert.equal(highlight.canonicalUrl, 'https://www.snapchat.com/@nasa/highlight/7479819b-d2de-44ff-a394-8db45a27c8d6');
  const stories = analyzeLink('https://www.snapchat.com/@nasa/stories');
  assert.equal(stories.ok, true);
  const snap = analyzeLink('https://www.snapchat.com/@nasa/dd37dcbc-afe9-49a0-9c62-147b61996089');
  assert.equal(snap.ok, true);
  // Snapchat short/shared link hosts are kept for resolution and link resolution knows them.
  const storyShort = analyzeLink('https://story.snapchat.com/s/nasa/dd37dcbc-afe9-49a0-9c62-147b61996089');
  assert.equal(storyShort.ok, true);
  assert.equal(storyShort.canonicalUrl, 'https://story.snapchat.com/s/nasa/dd37dcbc-afe9-49a0-9c62-147b61996089');
  assert.equal(needsResolution('https://t.snapchat.com/abc123'), true);
  assert.equal(needsResolution('https://story.snapchat.com/s/nasa/abc'), true);
  assert.equal(needsResolution('https://www.snapchat.com/t/abc123'), true);
  assert.equal(needsResolution('https://www.snapchat.com/spotlight/W7_abc'), false);
  const tShort = analyzeLink('https://t.snapchat.com/abc123');
  assert.equal(tShort.ok, true);
  assert.equal(tShort.canonicalUrl, 'https://t.snapchat.com/abc123');
  // Snapchat audio plans download the media via snapchat-web and convert audio with ffmpeg.
  assert.deepEqual(getDownloadPlan('snapchat', spotlight.canonicalUrl, 'audio'), [
    { engine: 'snapchat-web', audioFromVideo: true },
    { engine: 'gallery-dl', extractAudio: true },
  ]);
});

test('Invalid and unsafe URLs are rejected', () => {
  for (const url of [
    'javascript:alert(1)',
    'ftp://example.com/file',
    'http://localhost:8080/x',
    'http://127.0.0.1/a',
    'http://192.168.0.10/video',
    'https://user:pass@example.com/video',
    'https://example.com:8081/video',
    'not a url',
  ]) {
    const analysis = analyzeLink(url);
    assert.equal(analysis.ok, false, url);
    assert.equal(analysis.code, 'INVALID_URL', url);
  }
});

test('Generic sites work via yt-dlp then gallery-dl; homepages are rejected', () => {
  const ok = analyzeLink('https://vimeo.com/123456789?utm_source=x');
  assert.equal(ok.ok, true);
  assert.equal(ok.platform, 'generic');
  assert.equal(ok.canonicalUrl, 'https://vimeo.com/123456789');
  assert.deepEqual(getDownloadPlan('generic', ok.canonicalUrl, 'video').map((p) => p.engine), ['yt-dlp', 'gallery-dl']);
  assert.equal(analyzeLink('https://example.com/').code, 'PROFILE_LINK');
});

test('audio plans: TikTok uses video+ffmpeg conversion; photo posts use the /video/ variant; YouTube stays direct', () => {
  const ttVideo = 'https://www.tiktok.com/@user/video/1234567890123';
  const ttPhoto = 'https://www.tiktok.com/@user/photo/1234567890123';
  const yt = 'https://www.youtube.com/watch?v=dQw4w9WgXcQ';
  assert.deepEqual(getDownloadPlan('youtube', yt, 'audio'), [{ engine: 'yt-dlp' }]);
  const tiktokAudio = getDownloadPlan('tiktok', ttVideo, 'audio');
  assert.equal(tiktokAudio[0].engine, 'yt-dlp');
  assert.equal(tiktokAudio[0].audioFromVideo, true);
  assert.deepEqual(getDownloadPlan('tiktok', ttPhoto, 'audio'), [{ engine: 'yt-dlp', urlVariant: 'video' }]);
  // Video mode for TikTok photo posts uses the built-in TikTok helper first.
  assert.deepEqual(getDownloadPlan('tiktok', ttPhoto, 'video'), [{ engine: 'tiktok-photos' }, { engine: 'gallery-dl' }]);
  // Other video platforms convert audio from the downloaded clip first.
  assert.equal(getDownloadPlan('twitter', 'https://x.com/a/status/1', 'audio')[0].extractAudio, true);
  assert.equal(getDownloadPlan('pinterest', 'https://www.pinterest.com/pin/1/', 'audio')[0].extractAudio, true);
  // Instagram share links are photo/carousel posts resolved by gallery-dl, so probe/audio start there.
  const igShare = 'https://www.instagram.com/share/ID1e5mRDm';
  assert.deepEqual(getDownloadPlan('instagram', igShare, 'audio'), [
    { engine: 'gallery-dl', extractAudio: true },
    { engine: 'yt-dlp', audioFromVideo: true },
  ]);
});

test('Cache keys are stable and include the output profile', () => {
  const base = { maxVideoHeight: 1080, audioFormat: 'mp3', audioBitrate: '192K' };
  const k1 = buildCacheKey('youtube', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'video', base);
  const k2 = buildCacheKey('youtube', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'video', { ...base });
  const k3 = buildCacheKey('youtube', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'video', { ...base, maxVideoHeight: 720 });
  const k4 = buildCacheKey('youtube', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'audio', base);
  const k5 = buildCacheKey('youtube', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', 'audio', { ...base, audioFormat: 'm4a' });
  assert.equal(k1, k2);
  assert.notEqual(k1, k3);
  assert.notEqual(k1, k4);
  assert.notEqual(k4, k5);
  assert.match(k1, /^[a-f0-9]{64}$/);
});
