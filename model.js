import { createHash } from 'node:crypto';
import { Fault } from './fault.js';

export const LIMITS = Object.freeze({ accounts: 50, chats: 1000, messages: 3000, events: 2000, intents: 5000, text: 32000, media: 16 * 1024 * 1024 });
export function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Fault(400, 'invalid_body');
  return value;
}
export function fields(value, allowed) {
  object(value);
  if (Object.keys(value).some(k => !allowed.includes(k))) throw new Fault(400, 'unknown_field');
  return value;
}
export function text(value, max = LIMITS.text, required = true) {
  if (value === undefined && !required) return undefined;
  if (typeof value !== 'string' || value.length > max || (required && !value.trim())) throw new Fault(400, 'invalid_text');
  return value;
}
export function integer(value, fallback = 50, max = 200) {
  if (value === undefined) return fallback;
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw new Fault(400, 'invalid_limit');
  return value;
}
export function jid(value) {
  // Never accept broadcasts, status, newsletters, arbitrary domains or URLs.
  if (typeof value !== 'string' || !/^(?:[0-9]{5,20}@(s\.whatsapp\.net|lid)|[0-9]{5,25}(?:-[0-9]{5,20})?@g\.us)$/.test(value)) throw new Fault(400, 'invalid_chat_id');
  return value;
}
export function canonicalJid(value) { return typeof value === 'string' ? value.replace(/:\d+@/, '@') : ''; }
export function validJid(value) { try { return jid(canonicalJid(value)); } catch { return null; } }
export function fresh() {
  return { version: 1, auth: null, resume: false, contacts: {}, chats: {}, messages: {}, events: [], sequence: 0, intents: {}, coverage: 'partial' };
}
export function stableHash(value) {
  const stable = v => Array.isArray(v) ? v.map(stable) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, stable(v[k])])) : v;
  return createHash('sha256').update(JSON.stringify(stable(value))).digest('hex');
}
export function messageId(key) {
  return Buffer.from(JSON.stringify([canonicalJid(key.remoteJid), key.id, !!key.fromMe, canonicalJid(key.participant) || null])).toString('base64url');
}
export function content(raw) {
  let value = raw?.message || {};
  for (let i = 0; i < 6; i++) {
    if (value.ephemeralMessage || value.viewOnceMessage || value.viewOnceMessageV2 || value.viewOnceMessageV2Extension) return { unsupported: true };
    const nested = value.documentWithCaptionMessage || value.editedMessage;
    if (!nested?.message) break;
    value = nested.message;
  }
  return value;
}
export function normalize(raw) {
  if (!validJid(raw?.key?.remoteJid) || typeof raw?.key?.id !== 'string' || raw.key.id.length > 200) return null;
  const c = content(raw);
  const type = ['image', 'video', 'audio', 'document', 'sticker'].find(t => c[`${t}Message`]);
  const media = type ? c[`${type}Message`] : null;
  const key = { ...raw.key, remoteJid: canonicalJid(raw.key.remoteJid) };
  const timestamp = Number(raw.messageTimestamp || 0);
  return {
    id: messageId(key), provider_id: key.id, chat_id: key.remoteJid,
    sender_id: canonicalJid(key.participant || (key.fromMe ? '' : key.remoteJid)) || null,
    outgoing: !!key.fromMe, timestamp: Number.isFinite(timestamp) ? timestamp : 0,
    text: String(c.conversation || c.extendedTextMessage?.text || media?.caption || '').slice(0, LIMITS.text),
    type: type || (c.conversation || c.extendedTextMessage ? 'text' : 'unsupported'),
    reply_to_provider_id: (c.extendedTextMessage?.contextInfo || media?.contextInfo)?.stanzaId || null,
    ...(media ? { media: { mime_type: String(media.mimetype || 'application/octet-stream').slice(0, 100), filename: String(media.fileName || type).slice(0, 180), size: Number(media.fileLength || 0), voice: !!media.ptt } } : {})
  };
}
export function event(state, type, data) {
  if (data && typeof data === 'object' && Object.hasOwn(data, 'preview_cached_at')) {
    const { preview_cached_at, ...publicData } = data; data = publicData;
  }
  state.events.push({ id: ++state.sequence, type, timestamp: Date.now(), data });
  if (state.events.length > LIMITS.events) state.events.splice(0, state.events.length - LIMITS.events);
}
export function sanitizeRaw(raw) {
  const clean = (value, depth = 0) => {
    if (depth > 12) return undefined;
    if (value === null || typeof value !== 'object' || value instanceof Uint8Array) return value;
    if (Array.isArray(value)) return value.map(v => clean(v, depth + 1));
    return Object.fromEntries(Object.entries(value).filter(([key]) => !key.startsWith('viewOnceMessage') && key !== 'quotedMessage' && key !== 'thumbnail' && key !== 'jpegThumbnail').map(([key, v]) => [key, clean(v, depth + 1)]));
  };
  return clean(raw);
}
export function remember(state, raw, notify = true) {
  const msg = normalize(raw);
  if (!msg) return;
  const exists = state.messages[msg.id];
  if (exists?.message.type === 'deleted') return exists.message;
  state.messages[msg.id] = { cached_at: exists?.cached_at ?? Date.now(), message: { ...msg, ...(exists?.message.delivery_status === undefined ? {} : { delivery_status: exists.message.delivery_status }) }, read: exists?.read === true, ...(exists?.reactions ? { reactions: exists.reactions } : {}), ...(msg.type === 'unsupported' ? {} : { raw: sanitizeRaw(raw) }) };
  const chat = state.chats[msg.chat_id] ||= { id: msg.chat_id, title: msg.chat_id, unread_count: 0, timestamp: 0 };
  if (msg.timestamp >= chat.timestamp) { chat.timestamp = msg.timestamp; chat.last_message = msg.text.slice(0, 300); chat.preview_cached_at = Date.now(); }
  if (!exists && notify && !msg.outgoing) chat.unread_count++;
  if (notify && !exists) event(state, msg.outgoing ? 'message.sent' : 'message.received', msg);
  if (msg.outgoing) reconcile(state, msg, Number(raw.status) >= 2);
  const ids = Object.keys(state.messages);
  if (ids.length > LIMITS.messages) {
    ids.sort((a, b) => state.messages[a].message.timestamp - state.messages[b].message.timestamp);
    for (const id of ids.slice(0, ids.length - LIMITS.messages)) delete state.messages[id];
  }
  const chats = Object.keys(state.chats);
  if (chats.length > LIMITS.chats) {
    chats.sort((a, b) => state.chats[a].timestamp - state.chats[b].timestamp);
    for (const id of chats.slice(0, chats.length - LIMITS.chats)) delete state.chats[id];
  }
  return msg;
}
export function reconcile(state, msg, acknowledged = false) {
  if (!msg.outgoing) return;
  for (const intent of Object.values(state.intents)) {
    if (!intent.provider_id || intent.provider_id !== msg.provider_id || intent.chat_id !== msg.chat_id || intent.status === 'done') continue;
    if (acknowledged) intent.acknowledged = true;
    // Keep echo evidence with the durable intent even before ACK arrives:
    // the bounded message cache may evict it before a late server receipt.
    intent.ack_message = msg;
    finishIntent(state, intent);
  }
}
export function finishIntent(state, intent) {
  if (intent.status !== 'unknown' || !intent.acknowledged || !intent.ack_message && !intent.content_expired) return;
  intent.status = 'done';
  intent.result = intent.content_expired ? { ok: true, content_expired: true, read_receipt: 'not_sent_reconciled', reconciled: true } : { ok: true, message: intent.ack_message, read_receipt: 'not_sent_reconciled', reconciled: true };
  delete intent.ack_message;
  event(state, 'operation.reconciled', { action: intent.action, ...(intent.result.message ? { message_id: intent.result.message.id } : {}) });
}
export function acknowledge(state, key, status) {
  if (!key.fromMe || !Number.isFinite(Number(status)) || Number(status) < 2) return;
  for (const intent of Object.values(state.intents)) {
    if (intent.provider_id !== key.id || intent.chat_id !== key.remoteJid || intent.status === 'done') continue;
    intent.acknowledged = true;
    const stored = state.messages[normalize({ key })?.id];
    if (stored?.message.outgoing) intent.ack_message = stored.message;
    finishIntent(state, intent);
  }
}
export function boundedChats(state, updates) {
  for (const chat of updates.slice(0, LIMITS.chats)) {
    const id = validJid(chat.id);
    if (!id) continue;
    const old = state.chats[id] || { id, title: id, unread_count: 0, timestamp: 0 };
    state.chats[id] = { ...old, title: String(chat.name || chat.subject || old.title).slice(0, 200), unread_count: Math.max(0, Number(chat.unreadCount ?? old.unread_count) || 0), timestamp: Number(chat.conversationTimestamp || old.timestamp) || 0,
      group: id.endsWith('@g.us'), archived: Boolean(chat.archived ?? old.archived), pinned: Boolean(chat.pinned ?? old.pinned), mute_until: Number(chat.muteEndTime ?? old.mute_until ?? 0) || 0 };
  }
  const ids = Object.keys(state.chats);
  for (const id of ids.sort((a, b) => state.chats[b].timestamp - state.chats[a].timestamp).slice(LIMITS.chats)) delete state.chats[id];
}
