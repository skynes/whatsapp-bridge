import { randomBytes } from 'node:crypto';
import { Fault } from './store.js';
import { fields, text, jid, stableHash, LIMITS, remember, event, finishIntent } from './model.js';
export { mediaInput } from './media.js';
import { validateHistory, requestHistory } from './directory.js';
import { mediaInput } from './media.js';

export function validate(action, input) {
  if (action === 'history') return validateHistory(input);
  const extra = { send: ['text', 'media', 'reply_to'], forward: ['message_id', 'source_chat_id'], edit: ['message_id', 'text'], delete: ['message_id'], reaction: ['message_id', 'reaction'], read: ['message_ids'], presence: ['state', 'ttl_seconds'], archive: ['value'], pin: ['value'], mute: ['until'], unread: ['value'] };
  if (!Object.hasOwn(extra, action)) throw new Fault(404, 'route_not_found');
  fields(input, ['confirmed', 'idempotency_key', 'chat_id', ...extra[action]]);
  if (input.confirmed !== true) throw new Fault(403, 'confirmation_required');
  if (typeof input.idempotency_key !== 'string' || !/^[A-Za-z0-9_-]{8,120}$/.test(input.idempotency_key) || ['__proto__', 'constructor', 'prototype'].includes(input.idempotency_key)) throw new Fault(400, 'invalid_idempotency_key');
  jid(input.chat_id);
  if (action === 'send') {
    if (input.text !== undefined) text(input.text);
    if (input.media) input.media = mediaInput(input.media);
    if (!input.text && !input.media) throw new Fault(400, 'message_required');
    if (input.reply_to !== undefined) text(input.reply_to, 600);
  }
  if (action === 'edit') text(input.text);
  if (['edit', 'delete', 'reaction', 'forward'].includes(action)) text(input.message_id, 600);
  if (action === 'forward') jid(input.source_chat_id);
  if (action === 'reaction') text(input.reaction, 32, false);
  if (action === 'reaction' && typeof input.reaction !== 'string') throw new Fault(400, 'invalid_reaction');
  if (action === 'read' && (!Array.isArray(input.message_ids) || !input.message_ids.length || input.message_ids.length > 100 || input.message_ids.some(id => typeof id !== 'string' || !id || id.length > 600))) throw new Fault(400, 'invalid_message_ids');
  if (action === 'presence' && (!['composing', 'recording', 'paused'].includes(input.state) || !Number.isInteger(input.ttl_seconds ?? 10) || (input.ttl_seconds ?? 10) < 1 || (input.ttl_seconds ?? 10) > 30)) throw new Fault(400, 'invalid_presence');
  if (['archive', 'pin', 'unread'].includes(action) && typeof input.value !== 'boolean') throw new Fault(400, 'invalid_chat_value');
  if (action === 'mute' && (input.until !== null && (!Number.isSafeInteger(input.until) || input.until <= Math.floor(Date.now() / 1000) || input.until > Math.floor(Date.now() / 1000) + 366 * 86400))) throw new Fault(400, 'invalid_mute_until');
  return input;
}
export function connected(e) {
  if (e.failed) throw new Fault(503, 'storage_unavailable');
  if (e.status !== 'connected' || !e.socket) throw new Fault(409, 'account_not_connected');
  return e.socket;
}
export function item(e, id, chat) {
  const found = Object.hasOwn(e.data.messages, id) ? e.data.messages[id] : null;
  if (!found?.raw || found.message.chat_id !== chat) throw new Fault(404, 'message_not_found');
  return found;
}
export async function bounded(promise, ms = 35000) {
  let timer;
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Fault(504, 'provider_timeout')), ms); timer.unref(); })]); }
  finally { clearTimeout(timer); }
}
export function markRead(state, ids) {
  for (const id of new Set(ids)) {
    const stored = state.messages[id];
    if (!stored || stored.read || stored.message.outgoing) continue;
    stored.read = true;
    const chat = state.chats[stored.message.chat_id];
    if (chat) chat.unread_count = Math.max(0, chat.unread_count - 1);
  }
}
export function operationStatus(e, key) {
  if (typeof key !== 'string' || !/^[A-Za-z0-9_-]{8,120}$/.test(key)) throw new Fault(400, 'invalid_idempotency_key');
  const intent = Object.hasOwn(e.data.intents, key) ? e.data.intents[key] : null;
  if (!intent) throw new Fault(404, 'operation_not_found');
  return { status: intent.status, action: intent.action || null, timestamp: intent.timestamp, ...(intent.result ? { result: intent.result } : {}), retry_safe: intent.status === 'done' };
}
export async function write(manager, id, action, body) {
  const input = validate(action, body); const e = await manager.entry(id);
  await manager.purge(e);
  return manager.operation(e, async () => {
    await e.queue;
    const hash = stableHash({ action, input }); const key = input.idempotency_key;
    const old = Object.hasOwn(e.data.intents, key) ? e.data.intents[key] : null;
    if (old) {
      if (old.hash !== hash) throw new Fault(409, 'idempotency_conflict');
      if (old.status !== 'done') throw new Fault(409, 'outcome_unknown');
      return old.result;
    }
    const socket = connected(e); const epoch = e.epoch;
    const reference = input.reply_to || input.message_id;
    const target = reference ? item(e, reference, input.source_chat_id || input.chat_id) : null;
    if (['edit', 'delete'].includes(action) && !target.message.outgoing) throw new Fault(403, 'own_message_required');
    if (action === 'edit' && target.message.type !== 'text') throw new Fault(400, 'text_edit_only');
    if (action === 'forward' && !['text', 'image', 'video', 'audio', 'document', 'sticker'].includes(target.message.type)) throw new Fault(400, 'unsupported_message_type');
    const reads = action === 'read' ? [...new Set(input.message_ids)].map(mid => item(e, mid, input.chat_id)).filter(m => !m.message.outgoing && !m.read) : [];
    const chatAction = ['archive', 'pin', 'mute', 'unread'].includes(action);
    const chatIds = Object.keys(e.data.messages).filter(mid => e.data.messages[mid].message.chat_id === input.chat_id);
    const unreadBefore = e.data.chats[input.chat_id]?.unread_count || 0;
    const last = Object.values(e.data.messages).filter(m => m.raw && m.message.chat_id === input.chat_id).sort((a, b) => b.message.timestamp - a.message.timestamp)[0];
    if (chatAction && (!e.data.chats[input.chat_id] || !last)) throw new Fault(409, 'chat_context_required');
    if (action === 'presence' && input.state !== 'paused' && (e.activity?.size || 0) >= 100 && !e.activity.has(input.chat_id)) throw new Fault(429, 'activity_capacity');
    if (Object.keys(e.data.intents).length >= LIMITS.intents) throw new Fault(429, 'idempotency_capacity');
    const providerId = ['send', 'forward'].includes(action) ? randomBytes(16).toString('hex').toUpperCase() : null;
    const current = () => e.epoch === epoch && e.socket === socket && !manager.closed;
    await manager.mutate(e, s => { s.intents[key] = { hash, status: 'pending', timestamp: Date.now(), action, chat_id: input.chat_id, provider_id: providerId }; }, current);
    let result;
    try {
      if (!current()) throw new Fault(409, 'outcome_unknown');
      let response;
      if (action === 'history') result = await bounded(requestHistory(socket, e, input));
      if (action === 'send') response = await bounded(socket.send(input.chat_id, input, target?.raw, providerId));
      if (action === 'forward') response = await bounded(socket.forward(input.chat_id, target.raw, providerId));
      if (action === 'edit') await bounded(socket.edit(input.chat_id, target.raw.key, input.text));
      if (action === 'delete') await bounded(socket.delete(input.chat_id, target.raw.key));
      if (action === 'reaction') await bounded(socket.reaction(input.chat_id, target.raw.key, input.reaction));
      if (action === 'read' && reads.length) await bounded(socket.read(reads.map(m => m.raw.key)));
      if (action === 'presence') {
        manager.releaseActivity(e, input.chat_id, false);
        await bounded(socket.presence(input.chat_id, input.state));
        if (e.epoch === epoch) manager.activity(e, input.chat_id, input.state, input.ttl_seconds ?? 10);
      }
      if (chatAction) {
        const lastMessages = [{ key: last.raw.key, messageTimestamp: last.message.timestamp }];
        const change = action === 'mute' ? { mute: input.until } : action === 'unread' ? { markRead: !input.value, lastMessages } : action === 'archive' ? { archive: input.value, lastMessages } : { pin: input.value };
        await bounded(socket.chatModify(input.chat_id, change));
      }
      if (['send', 'forward'].includes(action) && (!response?.key?.fromMe || response.key.id !== providerId || response.key.remoteJid !== input.chat_id)) throw new Fault(409, 'outcome_unknown');
      if (e.epoch !== epoch || e.socket !== socket) throw new Fault(409, 'outcome_unknown');
      await manager.mutate(e, s => {
        const msg = response ? remember(s, response, false) : null;
        result = result || { ok: true, ...(msg ? { message: msg } : {}), read_receipt: action === 'send' && target && !target.message.outgoing && !target.read ? 'pending' : 'not_requested' };
        if (action === 'edit') { const m = s.messages[input.message_id]; if (m?.raw) { m.message.text = input.text; m.raw.message = { extendedTextMessage: { text: input.text } }; event(s, 'message.edited', m.message); } }
        if (action === 'delete') { const m = s.messages[input.message_id]; if (m) { delete m.raw; m.message = { ...m.message, type: 'deleted', text: '' }; delete m.message.media; event(s, 'message.deleted', { id: input.message_id, chat_id: input.chat_id }); } }
        if (action === 'reaction') event(s, 'message.reaction', { id: input.message_id, chat_id: input.chat_id, reaction: input.reaction });
        if (action === 'read') markRead(s, reads.map(m => m.message.id));
        if (chatAction) {
          const c = s.chats[input.chat_id];
          if (action === 'archive') c.archived = input.value;
          if (action === 'pin') c.pinned = input.value;
          if (action === 'mute') c.mute_until = input.until || 0;
          if (action === 'unread') { c.marked_unread = input.value; if (!input.value) { const remaining = Math.max(0, c.unread_count - unreadBefore); markRead(s, chatIds); c.unread_count = remaining; } }
          event(s, 'chat.updated', c);
        }
        s.intents[key].status = 'done'; s.intents[key].result = result;
      }, current);
    } catch {
      if (!e.failed) await manager.mutate(e, s => { const intent = s.intents[key]; if (intent && intent.status !== 'done') { intent.status = 'unknown'; finishIntent(s, intent); } });
      if (e.data.intents[key]?.status === 'done') return e.data.intents[key].result;
      throw new Fault(409, 'outcome_unknown');
    } finally { if (action !== 'presence') manager.releaseActivity(e, input.chat_id); }
    if (result.read_receipt === 'pending') {
      if (current()) {
        try { await bounded(socket.read([target.raw.key]), 5000); result = { ...result, read_receipt: 'sent' }; }
        catch { result = { ...result, read_receipt: 'failed' }; }
      }
      if (current()) {
        try { await manager.mutate(e, s => { if (!s.intents[key]) return; s.intents[key].result = result; if (result.read_receipt === 'sent') markRead(s, [target.message.id]); }, current); }
        catch { result = { ...result, read_receipt: 'outcome_unknown' }; }
      } else result = { ...result, read_receipt: 'outcome_unknown' };
    }
    return result;
  });
}
