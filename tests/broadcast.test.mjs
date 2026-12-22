import test from 'node:test';
import assert from 'node:assert/strict';
import {
  extractBroadcastContent,
  buildBroadcastDraft,
  validateBroadcastDraft,
  sendBroadcastContent,
} from '../src/core/broadcast.mjs';
import { broadcastConfirmKeyboard } from '../src/bot/keyboards.mjs';

const entities = [{ type: 'bold', offset: 0, length: 4 }];

test('extractBroadcastContent supports text, photo, video, document and rejects others', () => {
  const txt = extractBroadcastContent({ text: 'hello', entities });
  assert.deepEqual(txt, { type: 'text', text: 'hello', entities });

  const photo = extractBroadcastContent({
    photo: [{ file_id: 'small' }, { file_id: 'large' }],
    caption: 'cap',
    caption_entities: entities,
  });
  assert.deepEqual(photo, { type: 'photo', item: { type: 'photo', file_id: 'large' }, text: 'cap', entities });

  const video = extractBroadcastContent({ video: { file_id: 'vid' }, caption: '' });
  assert.equal(video.type, 'video');
  assert.equal(video.item.file_id, 'vid');

  const doc = extractBroadcastContent({ document: { file_id: 'doc1', file_name: 'a.pdf' }, caption: 'file cap' });
  assert.deepEqual(doc, {
    type: 'document',
    item: { type: 'document', file_id: 'doc1', file_name: 'a.pdf' },
    text: 'file cap',
    entities: [],
  });

  assert.equal(extractBroadcastContent({ sticker: { file_id: 's' } }).type, 'unsupported');
  assert.equal(extractBroadcastContent({}).type, 'unsupported');
});

test('buildBroadcastDraft and validateBroadcastDraft handle single media, albums and limits', () => {
  const textDraft = buildBroadcastDraft({ type: 'text', text: 'hi', entities });
  assert.deepEqual(textDraft, { kind: 'text', text: 'hi', entities });
  assert.equal(validateBroadcastDraft(textDraft).ok, true);

  const singlePhoto = buildBroadcastDraft({ type: 'photo', items: [{ type: 'photo', file_id: 'p1' }], text: 'cap' });
  assert.equal(singlePhoto.kind, 'photo');
  assert.equal(validateBroadcastDraft(singlePhoto).ok, true);

  const singleVideo = buildBroadcastDraft({ type: 'video', items: [{ type: 'video', file_id: 'v1' }], text: '' });
  assert.equal(singleVideo.kind, 'video');
  assert.equal(validateBroadcastDraft(singleVideo).ok, true);

  const docDraft = buildBroadcastDraft({ type: 'document', items: [{ type: 'document', file_id: 'd1' }], text: 'doc' });
  assert.equal(docDraft.kind, 'document');
  assert.equal(validateBroadcastDraft(docDraft).ok, true);

  const album = buildBroadcastDraft({
    type: 'photo',
    items: [
      { type: 'photo', file_id: 'p1' },
      { type: 'video', file_id: 'v1' },
      { type: 'photo', file_id: 'p2' },
    ],
    text: 'album cap',
    entities,
  });
  assert.equal(album.kind, 'media');
  assert.equal(album.media.length, 3);
  assert.equal(validateBroadcastDraft(album).ok, true);

  // Limits
  assert.equal(validateBroadcastDraft({ kind: 'text', text: 'x'.repeat(4097), entities: [] }).errorKey, 'admin.broadcast.error_text_long');
  assert.equal(validateBroadcastDraft({ kind: 'text', text: '   ', entities: [] }).errorKey, 'admin.broadcast.unsupported');
  assert.equal(
    validateBroadcastDraft({ kind: 'photo', media: [{ type: 'photo', file_id: 'p' }], text: 'x'.repeat(1025), entities: [] }).errorKey,
    'admin.broadcast.error_caption_long',
  );
  assert.equal(validateBroadcastDraft({ kind: 'photo', media: [{ type: 'photo', file_id: 'p' }], text: 'x'.repeat(1024), entities: [] }).ok, true);
  const eleven = Array.from({ length: 11 }, (_, i) => ({ type: 'photo', file_id: `p${i}` }));
  assert.equal(validateBroadcastDraft({ kind: 'media', media: eleven, text: '', entities: [] }).errorKey, 'admin.broadcast.error_too_many');
  assert.equal(validateBroadcastDraft({ kind: 'media', media: [{ type: 'document', file_id: 'x' }, { type: 'photo', file_id: 'p' }], text: '', entities: [] }).ok, false);
  assert.equal(validateBroadcastDraft(null).ok, false);
});

function fakeApi() {
  const calls = [];
  const record = (method) => async (...args) => {
    calls.push({ method, args });
    return { ok: true };
  };
  return {
    calls,
    sendMessage: record('sendMessage'),
    sendPhoto: record('sendPhoto'),
    sendVideo: record('sendVideo'),
    sendDocument: record('sendDocument'),
    sendMediaGroup: record('sendMediaGroup'),
  };
}

test('sendBroadcastContent maps each draft kind to the right Telegram method', async () => {
  const api = fakeApi();

  await sendBroadcastContent(api, 1, { kind: 'text', text: 'hello', entities });
  assert.equal(api.calls[0].method, 'sendMessage');
  assert.equal(api.calls[0].args[0], 1);
  assert.equal(api.calls[0].args[1], 'hello');
  assert.deepEqual(api.calls[0].args[2].entities, entities);
  assert.equal(api.calls[0].args[2].link_preview_options.is_disabled, true);

  await sendBroadcastContent(api, 2, { kind: 'photo', media: [{ type: 'photo', file_id: 'PHOTO' }], text: 'cap', entities });
  const photoCall = api.calls.at(-1);
  assert.equal(photoCall.method, 'sendPhoto');
  assert.equal(photoCall.args[1], 'PHOTO');
  assert.equal(photoCall.args[2].caption, 'cap');
  assert.deepEqual(photoCall.args[2].caption_entities, entities);

  await sendBroadcastContent(api, 3, { kind: 'video', media: [{ type: 'video', file_id: 'VIDEO' }], text: 'vcap', entities: [] }, { silent: true });
  const videoCall = api.calls.at(-1);
  assert.equal(videoCall.method, 'sendVideo');
  assert.equal(videoCall.args[1], 'VIDEO');
  assert.equal(videoCall.args[2].caption, 'vcap');
  assert.equal(videoCall.args[2].caption_entities, undefined);
  assert.equal(videoCall.args[2].disable_notification, true);

  await sendBroadcastContent(api, 4, { kind: 'document', document: { type: 'document', file_id: 'DOC' }, text: '', entities: [] });
  const docCall = api.calls.at(-1);
  assert.equal(docCall.method, 'sendDocument');
  assert.equal(docCall.args[1], 'DOC');
  assert.equal(docCall.args[2].caption, undefined);

  await sendBroadcastContent(api, 5, {
    kind: 'media',
    media: [
      { type: 'photo', file_id: 'P1' },
      { type: 'photo', file_id: 'P2' },
      { type: 'video', file_id: 'V1' },
    ],
    text: 'album caption',
    entities,
  });
  const groupCall = api.calls.at(-1);
  assert.equal(groupCall.method, 'sendMediaGroup');
  assert.equal(groupCall.args[0], 5);
  const group = groupCall.args[1];
  assert.equal(group.length, 3);
  assert.deepEqual(group.map((g) => g.type), ['photo', 'photo', 'video']);
  assert.deepEqual(group.map((g) => g.media), ['P1', 'P2', 'V1']);
  assert.equal(group[0].caption, 'album caption');
  assert.deepEqual(group[0].caption_entities, entities);
  assert.equal(group[1].caption, undefined);
  assert.equal(group[2].caption, undefined);

  await assert.rejects(sendBroadcastContent(api, 6, { kind: 'unknown' }));
});

test('broadcast confirmation keyboard has publish and cancel actions only', () => {
  const kb = broadcastConfirmKeyboard('ar');
  const buttons = kb.inline_keyboard.flat();
  assert.equal(buttons.length, 2);
  assert.deepEqual(buttons.map((b) => b.callback_data), ['ad:bconfirm', 'ad:bcancel']);
  assert.equal(buttons[0].text, 'نشر الآن');
  assert.equal(buttons[1].text, 'إلغاء');
  assert.equal(/[\p{Extended_Pictographic}]/u.test(JSON.stringify(kb)), false);
});
