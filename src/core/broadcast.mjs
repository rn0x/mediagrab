/**
 * Broadcast content helpers.
 * A broadcast draft is a plain JSON-serializable object stored in admin_sessions:
 *   { kind: 'text', text, entities }
 *   { kind: 'photo'|'video', media: [{ type, file_id }], text, entities }
 *   { kind: 'document', document: { type:'document', file_id }, text, entities }
 *   { kind: 'media', media: [{ type:'photo'|'video', file_id }, ...], text, entities }  // album 2..10 items
 * Media is sent by file_id (no re-upload) and formatting entities are forwarded as-is.
 */

export const MAX_BROADCAST_TEXT = 4096;
export const MAX_BROADCAST_CAPTION = 1024;
export const MAX_BROADCAST_ALBUM = 10;

/** Extracts broadcastable content from an incoming Telegram message. */
export function extractBroadcastContent(message) {
  const msg = message || {};
  const caption = typeof msg.caption === 'string' ? msg.caption : '';
  const captionEntities = Array.isArray(msg.caption_entities) ? msg.caption_entities : [];

  if (Array.isArray(msg.photo) && msg.photo.length > 0) {
    const photo = msg.photo[msg.photo.length - 1];
    return { type: 'photo', item: { type: 'photo', file_id: photo.file_id }, text: caption, entities: captionEntities };
  }
  if (msg.video && msg.video.file_id) {
    return { type: 'video', item: { type: 'video', file_id: msg.video.file_id }, text: caption, entities: captionEntities };
  }
  if (msg.document && msg.document.file_id) {
    return {
      type: 'document',
      item: { type: 'document', file_id: msg.document.file_id, file_name: msg.document.file_name || null },
      text: caption,
      entities: captionEntities,
    };
  }
  if (typeof msg.text === 'string') {
    return { type: 'text', text: msg.text, entities: Array.isArray(msg.entities) ? msg.entities : [] };
  }
  return { type: 'unsupported' };
}

/** Builds a draft from collected parts (single message or media group). */
export function buildBroadcastDraft({ type, items = [], text = '', entities = [] }) {
  const cleanText = typeof text === 'string' ? text : '';
  const cleanEntities = Array.isArray(entities) ? entities : [];
  if (type === 'text') return { kind: 'text', text: cleanText, entities: cleanEntities };
  if (type === 'document') {
    return { kind: 'document', document: items[0] || null, text: cleanText, entities: cleanEntities };
  }
  if (items.length === 1) {
    return { kind: items[0].type, media: [items[0]], text: cleanText, entities: cleanEntities };
  }
  return { kind: 'media', media: items.slice(0, MAX_BROADCAST_ALBUM), text: cleanText, entities: cleanEntities };
}

/** Returns { ok: true } or { ok: false, errorKey } using locale keys. */
export function validateBroadcastDraft(draft) {
  if (!draft || typeof draft !== 'object' || !draft.kind) return { ok: false, errorKey: 'admin.broadcast.unsupported' };
  if (draft.kind === 'text') {
    if (typeof draft.text !== 'string' || !draft.text.trim()) return { ok: false, errorKey: 'admin.broadcast.unsupported' };
    if (draft.text.length > MAX_BROADCAST_TEXT) return { ok: false, errorKey: 'admin.broadcast.error_text_long' };
    return { ok: true };
  }
  if (typeof draft.text === 'string' && draft.text.length > MAX_BROADCAST_CAPTION) {
    return { ok: false, errorKey: 'admin.broadcast.error_caption_long' };
  }
  if (draft.kind === 'photo' || draft.kind === 'video') {
    const item = Array.isArray(draft.media) ? draft.media[0] : null;
    if (!item || !item.file_id || item.type !== draft.kind) return { ok: false, errorKey: 'admin.broadcast.unsupported' };
    return { ok: true };
  }
  if (draft.kind === 'document') {
    if (!draft.document || !draft.document.file_id) return { ok: false, errorKey: 'admin.broadcast.unsupported' };
    return { ok: true };
  }
  if (draft.kind === 'media') {
    const items = Array.isArray(draft.media) ? draft.media : [];
    if (items.length < 2) return { ok: false, errorKey: 'admin.broadcast.unsupported' };
    if (items.length > MAX_BROADCAST_ALBUM) return { ok: false, errorKey: 'admin.broadcast.error_too_many' };
    if (items.some((m) => !m || !m.file_id || !['photo', 'video'].includes(m.type))) {
      return { ok: false, errorKey: 'admin.broadcast.unsupported' };
    }
    return { ok: true };
  }
  return { ok: false, errorKey: 'admin.broadcast.unsupported' };
}

/**
 * Sends draft content to one chat. Works for previews (admin chat) and real delivery.
 * `api` is a grammY Api instance (bot.api).
 */
export async function sendBroadcastContent(api, chatId, draft, { silent = false } = {}) {
  const entities = Array.isArray(draft.entities) && draft.entities.length > 0 ? draft.entities : undefined;
  const caption = typeof draft.text === 'string' && draft.text.length > 0 ? draft.text : undefined;
  const base = silent ? { disable_notification: true } : {};

  switch (draft.kind) {
    case 'text':
      return api.sendMessage(chatId, draft.text, {
        ...base,
        entities,
        link_preview_options: { is_disabled: true },
      });
    case 'photo':
      return api.sendPhoto(chatId, draft.media[0].file_id, {
        ...base,
        caption,
        caption_entities: caption ? entities : undefined,
      });
    case 'video':
      return api.sendVideo(chatId, draft.media[0].file_id, {
        ...base,
        caption,
        caption_entities: caption ? entities : undefined,
        supports_streaming: true,
      });
    case 'document':
      return api.sendDocument(chatId, draft.document.file_id, {
        ...base,
        caption,
        caption_entities: caption ? entities : undefined,
      });
    case 'media': {
      const group = draft.media.map((m, index) => {
        const entry = { type: m.type, media: m.file_id };
        if (index === 0 && caption) {
          entry.caption = caption;
          if (entities) entry.caption_entities = entities;
        }
        return entry;
      });
      return api.sendMediaGroup(chatId, group, base);
    }
    default:
      throw new Error(`Unsupported broadcast draft kind: ${draft.kind}`);
  }
}
