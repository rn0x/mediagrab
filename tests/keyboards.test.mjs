import test from 'node:test';
import assert from 'node:assert/strict';
import * as kb from '../src/bot/keyboards.mjs';
import * as texts from '../src/bot/texts.mjs';

const statuses = [
  { platform: 'youtube', name: 'YouTube', exists: false, size: 0, mtime: null, timezone: 'Asia/Riyadh' },
  { platform: 'tiktok', name: 'TikTok', exists: true, size: 1024, mtime: Date.now(), timezone: 'Asia/Riyadh' },
  { platform: 'instagram', name: 'Instagram', exists: true, size: 2048, mtime: Date.now(), timezone: 'Asia/Riyadh' },
];

test('cookies list shows each platform exactly once (no duplicated set/delete rows)', () => {
  const board = kb.cookiesKeyboard('ar', statuses);
  const buttons = board.inline_keyboard.flat();
  for (const st of statuses) {
    const matching = buttons.filter((b) => b.text.includes(st.name));
    assert.equal(matching.length, 1, `${st.name} must appear exactly once in the list`);
    assert.equal(matching[0].callback_data, `ad:cookie:${st.platform}`);
  }
  assert.equal(buttons.some((b) => String(b.callback_data).includes(':del:') || String(b.callback_data).includes(':set:')), false);
  assert.equal(buttons.some((b) => String(b.callback_data).includes('cdel') || String(b.callback_data).includes('cset')), false);
  const back = buttons.filter((b) => b.callback_data === 'ad:home');
  assert.equal(back.length, 1);
  assert.equal(/[\p{Extended_Pictographic}]/u.test(JSON.stringify(board)), false);
});

test('cookie detail panel has upload, conditional delete and back actions', () => {
  const existing = kb.cookieDetailKeyboard('en', 'tiktok', true).inline_keyboard.flat();
  assert.equal(existing.length, 3);
  assert.equal(existing[0].callback_data, 'ad:cset:tiktok');
  assert.equal(existing[0].text, 'Upload cookie file');
  assert.equal(existing[1].callback_data, 'ad:cdel:tiktok');
  assert.equal(existing[1].text, 'Delete cookies');
  assert.equal(existing[2].callback_data, 'ad:cookies');

  const missing = kb.cookieDetailKeyboard('en', 'youtube', false).inline_keyboard.flat();
  assert.equal(missing.length, 2);
  assert.equal(missing.some((b) => b.callback_data === 'ad:cdel:youtube'), false);
  assert.equal(missing[0].callback_data, 'ad:cset:youtube');
  assert.equal(/[\p{Extended_Pictographic}]/u.test(JSON.stringify([existing, missing])), false);
});

test('cookie detail text shows stored status or missing status cleanly', () => {
  const exists = texts.cookieDetailText('ar', statuses[1]);
  assert.match(exists, /TikTok/);
  assert.match(exists, /1\.0 KB/);
  assert.match(exists, /اختر الإجراء المطلوب/);
  assert.equal(/[\p{Extended_Pictographic}]/u.test(exists), false);

  const missing = texts.cookieDetailText('en', statuses[0]);
  assert.match(missing, /YouTube/);
  assert.match(missing, /no cookie file/i);
  assert.match(missing, /Choose an action/);
});
