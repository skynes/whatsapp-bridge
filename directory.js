import { Fault } from './store.js';
import { fields, jid, text, integer } from './model.js';
import { connected, item, bounded } from './actions.js';

export function contacts(state, updates) {
  state.contacts ||= {};
  for (const entry of (Array.isArray(updates) ? updates : []).slice(0, 5000)) {
    let id; try { id = jid(entry.id); } catch { continue; }
    const old = state.contacts[id] || { id, name: '', notify: '' };
    state.contacts[id] = { id, name: String(entry.name ?? old.name).slice(0, 200), notify: String(entry.notify ?? old.notify).slice(0, 200) };
  }
  for (const id of Object.keys(state.contacts).slice(5000)) delete state.contacts[id];
}
export function validateHistory(body) {
  fields(body, ['confirmed', 'idempotency_key', 'chat_id', 'message_id', 'count']);
  if (body.confirmed !== true) throw new Fault(403, 'confirmation_required');
  if (typeof body.idempotency_key !== 'string' || !/^[A-Za-z0-9_-]{8,120}$/.test(body.idempotency_key) || ['__proto__', 'constructor', 'prototype'].includes(body.idempotency_key)) throw new Fault(400, 'invalid_idempotency_key');
  return { ...body, chat_id: jid(body.chat_id), message_id: text(body.message_id, 600), count: integer(body.count, 30, 100) };
}
export async function extraRead(manager, e, route, url) {
  if (route === 'self') {
    const me = e.data.auth?.creds?.me;
    return { account: me ? { id: String(me.id || '').slice(0, 100), name: String(me.name || '').slice(0, 200) } : null, status: e.status };
  }
  if (route === 'chat') {
    const chat = jid(url.searchParams.get('chat_id'));
    if (!Object.hasOwn(e.data.chats, chat)) throw new Fault(404, 'chat_not_found');
    const { preview_cached_at, ...result } = e.data.chats[chat];
    return result;
  }
  if (route === 'message') {
    const chat = jid(url.searchParams.get('chat_id')); const id = text(url.searchParams.get('message_id'), 600);
    const entry = Object.hasOwn(e.data.messages, id) ? e.data.messages[id] : null;
    if (!entry || entry.message.chat_id !== chat) throw new Fault(404, 'message_not_found');
    return entry.message;
  }
  if (route === 'contacts') {
    const limit = integer(url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined);
    const after = url.searchParams.get('after') || ''; const query = (url.searchParams.get('query') || '').toLowerCase();
    if (query.length > 200 || after.length > 100) throw new Fault(400, 'invalid_query');
    const values = Object.values(e.data.contacts || {}).filter(c => c.id > after && `${c.id} ${c.name} ${c.notify}`.toLowerCase().includes(query)).sort((a, b) => a.id < b.id ? -1 : 1);
    const items = values.slice(0, limit);
    return { items, next_after: values.length > limit ? items.at(-1).id : null, coverage: 'synced_only' };
  }
  return manager.operation(e, async () => {
    const socket = connected(e);
    if (route === 'resolve') {
      const phone = url.searchParams.get('phone');
      if (typeof phone !== 'string' || !/^\+?[1-9][0-9]{6,14}$/.test(phone)) throw new Fault(400, 'invalid_phone');
      const result = await bounded(socket.resolve(phone.replace(/^\+/, '')));
      return result?.exists ? { exists: true, chat_id: jid(result.jid) } : { exists: false, chat_id: null };
    }
    const id = jid(url.searchParams.get('chat_id'));
    if (!id.endsWith('@g.us')) throw new Fault(400, 'group_required');
    if (!Object.hasOwn(e.data.chats, id)) throw new Fault(404, 'chat_not_found');
    const group = await bounded(socket.group(id));
    return { id, title: String(group.subject || '').slice(0, 200), description: String(group.desc || '').slice(0, 4000),
      participants: (group.participants || []).slice(0, 2000).flatMap(p => {
        try { return [{ id: jid(p.id), role: ['admin', 'superadmin'].includes(p.admin) ? p.admin : 'member' }]; } catch { return []; }
      }), partial: (group.participants || []).length > 2000 };
  });
}
export async function requestHistory(socket, e, input) {
  const source = item(e, input.message_id, input.chat_id);
  if (!Number.isFinite(source.message.timestamp) || source.message.timestamp <= 0) throw new Fault(409, 'history_anchor_unavailable');
  const requestId = await socket.history(input.count, source.raw.key, source.message.timestamp);
  return { ok: true, request_id: typeof requestId === 'string' ? requestId.slice(0, 200) : null, history_coverage: 'partial', completion: 'async_not_guaranteed' };
}
