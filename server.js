import http from 'node:http';
import { timingSafeEqual, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Vault, Fault } from './store.js';
import { Manager } from './manager.js';
import { fields, integer, jid, LIMITS } from './model.js';
import { extraRead } from './directory.js';
import { write, item, connected, bounded, operationStatus } from './actions.js';

const MAX_BODY = Math.ceil(LIMITS.media / 3) * 4 + 65536;
const digest = value => createHash('sha256').update(value).digest();
function send(res, status, value) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(value));
}
async function body(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) throw new Fault(415, 'json_required');
  if (req.headers['content-encoding'] && req.headers['content-encoding'] !== 'identity') throw new Fault(415, 'encoding_unsupported');
  if (Number(req.headers['content-length']) > MAX_BODY) throw new Fault(413, 'body_too_large');
  let size = 0; const chunks = [];
  for await (const chunk of req) { size += chunk.length; if (size > MAX_BODY) throw new Fault(413, 'body_too_large'); chunks.push(chunk); }
  try { return JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw new Fault(400, 'invalid_json'); }
}
function cursor(value) {
  if (!value) return null;
  try { const parsed = JSON.parse(Buffer.from(value, 'base64url').toString()); if (!Array.isArray(parsed) || parsed.length !== 2 || !Number.isFinite(parsed[0]) || typeof parsed[1] !== 'string') throw 0; return parsed; }
  catch { throw new Fault(400, 'invalid_cursor'); }
}
function page(values, url) {
  const limit = integer(url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined);
  const after = cursor(url.searchParams.get('cursor'));
  values.sort((a, b) => b.timestamp - a.timestamp || b.id.localeCompare(a.id));
  if (after) values = values.filter(v => v.timestamp < after[0] || v.timestamp === after[0] && v.id.localeCompare(after[1]) < 0);
  const items = values.slice(0, limit); const last = items.at(-1);
  return { items, next_cursor: values.length > limit ? Buffer.from(JSON.stringify([last.timestamp, last.id])).toString('base64url') : null, history_coverage: 'partial' };
}
export function createServer(manager, { token, rateLimit = 120, maxInflight = 8 } = {}) {
  if (typeof token !== 'string' || Buffer.byteLength(token) < 32 || /\s/.test(token)) throw new Fault(500, 'invalid_api_token');
  const expected = digest(`Bearer ${token}`); const rates = new Map(); let inflight = 0; const stats = { requests: 0, errors: 0 };
  return http.createServer({ maxHeaderSize: 8192, requestTimeout: 45000, headersTimeout: 10000, keepAliveTimeout: 5000 }, async (req, res) => {
    res.setHeader('cache-control', 'no-store'); res.setHeader('x-content-type-options', 'nosniff'); res.setHeader('referrer-policy', 'no-referrer');
    let entered = false;
    try {
      if (!timingSafeEqual(expected, digest(req.headers.authorization || ''))) throw new Fault(401, 'unauthorized');
      if (req.headers.origin) throw new Fault(403, 'browser_origin_forbidden');
      if (inflight >= maxInflight) throw new Fault(429, 'busy');
      entered = true; inflight++;
      const url = new URL(req.url, 'http://adapter.invalid');
      stats.requests++;
      if (url.pathname === '/ready' && req.method === 'GET') {
        const ready = !manager.closed && ![...manager.entries.values()].some(e => e.failed);
        return send(res, ready ? 200 : 503, { ready, connected_accounts: [...manager.entries.values()].filter(e => e.status === 'connected').length });
      }
      if (url.pathname === '/metrics' && req.method === 'GET') return send(res, 200, {
        ...stats, inflight, loaded_accounts: manager.entries.size,
        connected_accounts: [...manager.entries.values()].filter(e => e.status === 'connected').length,
        unresolved_operations: [...manager.entries.values()].reduce((n, e) => n + Object.values(e.data.intents).filter(i => i.status !== 'done').length, 0)
      });
      if (url.pathname === '/health' && req.method === 'GET') return send(res, 200, { status: manager.closed ? 'stopped' : 'ok', provider: 'baileys', release: '0.2.0', live_verified: false });
      if (url.pathname === '/v1/capabilities' && req.method === 'GET') return send(res, 200, {
        mode: 'unofficial_linked_device', login: ['qr', 'pairing_code'], history: 'partial_local_cache', events: 'durable_polling',
        send: ['text', 'image', 'video', 'audio', 'voice', 'document', 'reply', 'forward'],
        actions: ['edit_own', 'delete_own', 'reaction', 'read', 'presence', 'archive', 'pin', 'mute', 'unread', 'history_request'],
        reads: ['self', 'chat', 'message', 'contacts_synced', 'group_metadata', 'phone_resolve'],
        reconciliation: 'provider_id_send_forward_only',
        unsupported: ['full_history', 'status_stories', 'channels', 'contacts_enumeration', 'group_administration', 'webhooks', 'bulk_send', 'view_once', 'disappearing_messages', 'drafts', 'uploading_presence', 'remote_global_search'],
        limits: { media_bytes: LIMITS.media, messages: LIMITS.messages, events: LIMITS.events, text_chars: LIMITS.text }
      });
      const match = url.pathname.match(/^\/v1\/accounts\/([A-Za-z0-9_-]{1,80})\/(status|connect|reauthenticate|disconnect|logout|pairing-code|chats|messages|events|media|send|forward|edit|delete|reaction|read|presence|archive|pin|mute|unread|operations|self|chat|message|contacts|group|resolve|history)$/);
      if (!match) throw new Fault(404, 'route_not_found');
      const [, id, route] = match; const now = Date.now();
      for (const [key, value] of rates) if (value.until < now) rates.delete(key);
      if (!rates.has(id) && rates.size >= 1000) throw new Fault(429, 'rate_limit');
      const rate = rates.get(id) || { count: 0, writes: 0, until: now + 60000 }; rates.set(id, rate);
      if (++rate.count > rateLimit || req.method === 'POST' && ++rate.writes > 30) { res.setHeader('retry-after', '60'); throw new Fault(429, 'rate_limit'); }
      if (req.method === 'POST') {
        const input = await body(req);
        if (route === 'pairing-code') {
          fields(input, ['confirmed', 'phone']); if (input.confirmed !== true) throw new Fault(403, 'confirmation_required');
          return send(res, 200, await manager.pairingCode(id, input.phone));
        }
        if (['connect', 'reauthenticate', 'disconnect', 'logout'].includes(route)) {
          fields(input, ['confirmed']); if (input.confirmed !== true) throw new Fault(403, 'confirmation_required');
          if (route === 'reauthenticate') { const previous = await manager.disconnect(id, true); return send(res, 200, { ...await manager.connect(id), previous_remote_revoked: previous.remote_revoked }); }
          return send(res, 200, route === 'connect' ? await manager.connect(id) : await manager.disconnect(id, route === 'logout'));
        }
        return send(res, 200, await write(manager, id, route, input));
      }
      if (req.method !== 'GET') throw new Fault(405, 'method_not_allowed');
      const e = await manager.entry(id); await e.queue; await manager.purge(e);
      if (e.failed) throw new Fault(503, 'storage_unavailable');
      if (route === 'status') return send(res, 200, manager.status(e));
      const epoch = e.epoch;
      if (['self', 'chat', 'message', 'contacts', 'group', 'resolve'].includes(route)) {
        const result = await extraRead(manager, e, route, url);
        if (epoch !== e.epoch) throw new Fault(409, 'session_invalidated');
        return send(res, 200, result);
      }
      if (route === 'operations') return send(res, 200, operationStatus(e, url.searchParams.get('idempotency_key')));
      if (route === 'chats') {
        const search = (url.searchParams.get('q') || '').toLowerCase().slice(0, 200);
      return send(res, 200, page(Object.values(e.data.chats).map(({ preview_cached_at, ...c }) => c).filter(c => (!search || `${c.title} ${c.id}`.toLowerCase().includes(search)) && (url.searchParams.get('unread') !== 'true' || c.unread_count > 0)), url));
      }
      if (route === 'messages') {
        const chat = jid(url.searchParams.get('chat_id')); const sender = url.searchParams.get('sender_id'); if (sender) jid(sender);
        const q = (url.searchParams.get('q') || '').toLowerCase().slice(0, 200);
        return send(res, 200, page(Object.values(e.data.messages).map(v => v.message).filter(m => m.chat_id === chat && (!sender || m.sender_id === sender) && (!q || m.text.toLowerCase().includes(q))), url));
      }
      if (route === 'events') {
        const after = Number(url.searchParams.get('after') || 0); const limit = integer(url.searchParams.has('limit') ? Number(url.searchParams.get('limit')) : undefined);
        if (!Number.isSafeInteger(after) || after < 0 || after > e.data.sequence) throw new Fault(400, 'invalid_cursor');
        const floor = Math.max(e.data.event_floor || 0, e.data.events[0]?.id - 1 || 0);
        if (after < floor) return send(res, 410, { error: { code: 'event_cursor_expired' }, earliest_cursor: floor, latest_cursor: e.data.sequence });
        const events = e.data.events.filter(v => v.id > after).slice(0, limit);
        return send(res, 200, { events, next_cursor: events.at(-1)?.id ?? after, latest_cursor: e.data.sequence });
      }
      if (route === 'media') {
        const chat = jid(url.searchParams.get('chat_id')); const found = item(e, url.searchParams.get('message_id'), chat);
        if (!found.message.media) throw new Fault(404, 'media_not_found');
        if (found.message.media.size > LIMITS.media) throw new Fault(413, 'media_too_large');
        const bytes = await bounded(connected(e).download(found.raw));
        if (epoch !== e.epoch) throw new Fault(409, 'session_invalidated');
        if (!Buffer.isBuffer(bytes) || bytes.length > LIMITS.media) throw new Fault(413, 'media_too_large');
        res.writeHead(200, { 'content-type': 'application/octet-stream', 'content-disposition': 'attachment; filename="attachment"', 'content-length': bytes.length }); return res.end(bytes);
      }
      throw new Fault(405, 'method_not_allowed');
    } catch (error) {
      stats.errors++;
      if (!res.headersSent) send(res, error instanceof Fault ? error.status : 500, { error: { code: error instanceof Fault ? error.code : 'internal_error' } });
      else res.destroy();
    } finally { if (entered) inflight--; }
  });
}
export async function main(env = process.env, Storage = Vault) {
  const host = env.HOST || '127.0.0.1'; const port = Number(env.PORT || 3082);
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Fault(500, 'invalid_port');
  if (!['127.0.0.1', '::1', 'localhost'].includes(host) && env.ALLOW_NON_LOOPBACK !== 'true') throw new Fault(500, 'non_loopback_requires_opt_in');
  const encodedKey = env.SESSION_KEY || '';
  if (!/^[A-Za-z0-9+/]{43}=$/.test(encodedKey)) throw new Fault(500, 'invalid_storage_key');
  const store = new Storage(env.DATA_DIR || path.resolve('data'), Buffer.from(encodedKey, 'base64'));
  const manager = new Manager(store);
  const server = createServer(manager, { token: env.API_TOKEN });
  await store.init();
  try { await manager.restore(); await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, resolve); }); }
  catch (error) { await manager.close(); throw error; }
  const shutdown = () => { server.close(); manager.close().then(() => { process.exitCode = 0; }).catch(() => { process.exitCode = 1; }); };
  process.once('SIGTERM', shutdown); process.once('SIGINT', shutdown);
  console.log('WhatsApp adapter listening; message and credential logging disabled');
  return { server, manager };
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main().catch(error => { console.error(error instanceof Fault ? error.code : 'startup_failed'); process.exitCode = 1; });
