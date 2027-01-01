// Content TTL is based on first local receipt, not untrusted upstream timestamps.
// Authentication material and idempotency tombstones deliberately outlive content.
export const DEFAULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export function purgeContent(state, now = Date.now(), ttl = DEFAULT_RETENTION_MS) {
  const cutoff = now - ttl; let changed = false; const expired = new Set();
  for (const [id, stored] of Object.entries(state.messages)) {
    if (!Number.isFinite(stored.cached_at)) { stored.cached_at = now; changed = true; }
    if (stored.cached_at <= cutoff) { expired.add(id); delete state.messages[id]; changed = true; }
  }
  // Remove a contiguous event prefix: a consumer never silently skips removed events.
  let floor = state.event_floor || 0;
  for (const entry of state.events) if (entry.timestamp <= cutoff || expired.has(entry.data?.id)) floor = Math.max(floor, entry.id);
  if (floor > (state.event_floor || 0)) { state.events = state.events.filter(e => e.id > floor); state.event_floor = floor; changed = true; }
  for (const intent of Object.values(state.intents)) {
    if (intent.timestamp <= cutoff || expired.has(intent.ack_message?.id) || expired.has(intent.result?.message?.id)) {
      if (intent.ack_message || intent.result?.message || !intent.content_expired) {
        delete intent.ack_message;
        if (intent.result?.message) { const { message, ...rest } = intent.result; intent.result = { ...rest, content_expired: true }; }
        intent.content_expired = true; changed = true;
      }
    }
  }
  if (expired.size) for (const chat of Object.values(state.chats)) {
    const last = Object.values(state.messages).filter(m => m.message.chat_id === chat.id).sort((a,b) => b.message.timestamp - a.message.timestamp)[0];
    chat.last_message = last?.message.text.slice(0, 300) || '';
  }
  for (const chat of Object.values(state.chats)) {
    if (!Number.isFinite(chat.preview_cached_at)) { chat.preview_cached_at = now; changed = true; }
    if (chat.preview_cached_at <= cutoff && chat.last_message) { chat.last_message = ''; changed = true; }
  }
  return changed;
}
