import { randomUUID } from 'node:crypto';
import { Fault, accountId, cloneState } from './store.js';
import { purgeContent } from './retention.js';
import { contacts } from './directory.js';
import { fresh, event, remember, boundedChats, normalize, LIMITS, acknowledge, finishIntent } from './model.js';
import { createProvider, newAuth, qrImage } from './provider.js';
import { pairingPhone, maskedPhone, validPairingCode, PAIRING_TTL_MS, PAIRING_COOLDOWN_MS, PAIRING_TIMEOUT_MS } from './pairing.js';

function resetLink(state, auth = null) {
  for (const key of Object.keys(state)) delete state[key];
  Object.assign(state, fresh(), { auth });
}

export class Manager {
  constructor(store, { provider = createProvider, auth = newAuth, qr = qrImage, reconnectMs = 1000, idleMs = 900000, maxLoaded = 10 } = {}) {
    Object.assign(this, { store, provider, auth, qr, reconnectMs, idleMs, maxLoaded });
    this.entries = new Map(); this.loading = new Map(); this.closed = false;
    this.sweep = setInterval(() => this.expire().catch(() => {}), Math.min(idleMs, 60000)); this.sweep.unref();
  }
  async entry(id, create = false) {
    accountId(id);
    if (this.closed) throw new Fault(503, 'adapter_stopped');
    if (this.entries.has(id)) {
      const e = this.entries.get(id);
      if (e.evicting) throw new Fault(409, 'account_busy');
      e.used = Date.now(); return e;
    }
    if (this.loading.has(id)) return this.loading.get(id);
    if (this.entries.size + this.loading.size >= this.maxLoaded) throw new Fault(429, 'active_account_limit');
    const pending = (async () => {
      const data = await this.store.load(id);
      if (!data && !create) throw new Fault(404, 'account_not_found');
      if (!data && (await this.store.ids()).length >= LIMITS.accounts) throw new Fault(429, 'account_limit');
      if (data && (data.version !== 1 || !data.messages || !data.events || !data.intents)) throw new Fault(503, 'storage_unreadable');
      if (this.closed) throw new Fault(503, 'adapter_stopped');
      const e = { id, data: data || fresh(), queue: Promise.resolve(), ops: Promise.resolve(), incoming: Promise.resolve(), pending: 0, epoch: 0, socket: null, status: 'disconnected', used: Date.now(), attempt: 0, desired: false };
      let recovered = purgeContent(e.data);
      if (data && !data.auth && (Object.keys(data.chats).length || Object.keys(data.contacts || {}).length ||
          Object.keys(data.messages).length || Object.keys(data.intents).length || data.events.some(item => !item.type.startsWith('session.')))) {
        resetLink(e.data);
        recovered = true;
      }
      for (const intent of Object.values(e.data.intents)) {
        const before = intent.status;
        if (intent.status === 'pending') intent.status = 'unknown';
        if (intent.status === 'done' && intent.result?.read_receipt === 'pending') {
          intent.result = { ...intent.result, read_receipt: 'outcome_unknown' };
          recovered = true;
        }
        finishIntent(e.data, intent);
        recovered ||= before !== intent.status;
      }
      if (recovered) await this.store.save(id, e.data);
      this.entries.set(id, e); return e;
    })();
    this.loading.set(id, pending);
    try { return await pending; } finally { this.loading.delete(id); }
  }
  async purge(e) {
    await e.queue;
    const probe = cloneState(e.data);
    if (purgeContent(probe)) await this.mutate(e, state => purgeContent(state));
  }
  mutate(e, fn, guard = () => true) {
    const run = e.queue.then(async () => {
      if (e.failed) throw new Fault(503, 'storage_unavailable');
      if (!guard()) throw new Fault(409, 'outcome_unknown');
      const next = cloneState(e.data); const result = await fn(next);
      purgeContent(next);
      if (!guard()) throw new Fault(409, 'outcome_unknown');
      try { await this.store.save(e.id, next); } catch (error) {
        e.failed = true; this.stop(e); e.status = 'storage_error'; throw error;
      }
      e.data = next; return result;
    });
    e.queue = run.catch(() => {}); return run;
  }
  operation(e, fn) {
    if (this.closed || e.evicting) return Promise.reject(new Fault(503, 'adapter_stopped'));
    e.pending++;
    const run = e.ops.then(() => {
      if (this.closed || e.evicting) throw new Fault(503, 'adapter_stopped');
      return fn();
    }).finally(() => { e.pending--; e.used = Date.now(); });
    e.ops = run.catch(() => {}); return run;
  }
  stop(e, end = true) {
    e.epoch++; clearTimeout(e.timer); e.timer = null; e.qr = null;
    clearTimeout(e.pairingTimer); e.pairingTimer = null; e.pairing = null;
    e.cancelPairing?.(); e.cancelPairing = null;
    this.releaseActivity(e);
    const socket = e.socket; e.socket = null; if (end) socket?.stop();
  }
  releaseActivity(e, chat, notify = true) {
    for (const [id, lease] of e.activity || []) {
      if (chat && id !== chat) continue;
      clearTimeout(lease.timer); e.activity.delete(id);
      if (notify) Promise.resolve().then(() => lease.socket.presence(id, 'paused')).catch(() => {});
    }
  }
  activity(e, chat, state, seconds) {
    this.releaseActivity(e, chat, false);
    if (state === 'paused') return;
    e.activity ||= new Map();
    const lease = { socket: e.socket };
    lease.timer = setTimeout(() => this.releaseActivity(e, chat), seconds * 1000);
    lease.timer.unref(); e.activity.set(chat, lease);
  }
  async launch(e) {
    if (this.closed || e.evicting || !e.desired || e.failed) return;
    const run = this.open(e); e.launching = run;
    try { await run; } finally { if (e.launching === run) e.launching = null; }
  }
  async open(e) {
    this.stop(e); const epoch = e.epoch; e.status = 'connecting';
    try {
      const socket = await this.provider({ current: () => {
          if (e.epoch !== epoch || this.closed) throw new Fault(409, 'session_invalidated');
          return e.data;
        },
        mutate: fn => this.mutate(e, state => { if (e.epoch !== epoch || this.closed) throw new Fault(409, 'session_invalidated'); return fn(state); }),
        emit: (type, data) => {
          e.incoming = e.incoming.then(() => this.ingest(e, epoch, type, data)).catch(() => {
            if (e.epoch === epoch) { this.stop(e); e.status = 'storage_error'; }
          });
        }
      });
      if (e.epoch !== epoch || !e.desired || this.closed || e.evicting) socket.stop(); else e.socket = socket;
    } catch { if (e.epoch === epoch && !this.closed) this.retry(e); }
  }
  retry(e) {
    const interrupted = e.loginMode === 'pairing' && !e.data.auth?.creds?.registered;
    this.stop(e);
    if (interrupted) { e.desired = false; e.status = 'pairing_interrupted'; return; }
    if (this.closed || e.evicting || !e.desired || e.failed || e.attempt >= 8) { e.status = e.failed ? 'storage_error' : 'disconnected'; return; }
    e.status = 'reconnecting';
    e.timer = setTimeout(() => this.launch(e), Math.min(60000, this.reconnectMs * 2 ** e.attempt++)); e.timer.unref();
  }
  async ingest(e, epoch, type, payload) {
    if (this.closed || e.evicting || e.epoch !== epoch || e.failed) return;
    if (type === 'qr') {
      if (e.loginMode === 'pairing') return;
      const image = await this.qr(payload);
      if (!this.closed && e.epoch === epoch && e.loginMode !== 'pairing') { e.qr = { image, expires_at: Date.now() + 45000 }; e.status = 'qr_required'; }
      return;
    }
    if (type === 'paired') {
      clearTimeout(e.pairingTimer); e.pairingTimer = null; e.pairing = null; e.loginMode = 'qr';
      await this.mutate(e, state => {
        if (e.epoch !== epoch) return;
        if (state.link_id) resetLink(state, state.auth);
        state.resume = true;
      });
      return;
    }
    if (type === 'disconnected') {
      if (payload.loggedOut || payload.terminal) {
        this.stop(e); e.desired = false; e.status = payload.loggedOut ? 'logged_out' : 'connection_replaced';
        await this.mutate(e, state => { resetLink(state); event(state, 'session.closed', { reason: e.status }); });
      } else this.retry(e);
      return;
    }
    await this.mutate(e, state => {
      if (this.closed || e.epoch !== epoch) return;
      if (type === 'credentials' && state.auth) Object.assign(state.auth.creds, payload);
      if (type === 'connected') {
        clearTimeout(e.pairingTimer); e.pairingTimer = null; e.pairing = null; e.loginMode = 'qr';
        state.link_id ||= randomUUID(); state.resume = true; e.status = 'connected'; e.qr = null; e.attempt = 0;
        event(state, 'session.connected', {});
      }
      if (type === 'history') { boundedChats(state, payload.chats || []); for (const raw of (payload.messages || []).slice(-LIMITS.messages)) remember(state, raw, false); }
      if (type === 'contacts') contacts(state, payload);
      if (type === 'chats') boundedChats(state, payload);
      if (type === 'messages') for (const raw of payload.messages.slice(-LIMITS.messages)) remember(state, raw, payload.live);
      if (type === 'updates') for (const { key, update } of payload) {
        acknowledge(state, key, update.status);
        const id = normalize({ key })?.id; const item = state.messages[id]; if (!item) continue;
        const before = JSON.stringify(item.message);
        if (update.message === null) { item.message.text = ''; item.message.type = 'deleted'; delete item.message.media; delete item.raw; }
        else if (update.message && item.raw) remember(state, { ...item.raw, ...update, key }, false);
        if (update.status !== undefined) state.messages[id].message.delivery_status = update.status;
        if (before !== JSON.stringify(state.messages[id].message)) event(state, 'message.updated', state.messages[id].message);
      }
      if (type === 'deletions') for (const [id, item] of Object.entries(state.messages)) {
        if (item.message.type !== 'deleted' && (payload.all && payload.jid === item.message.chat_id || payload.keys?.some(k => normalize({ key: k })?.id === id))) {
          item.message.text = ''; item.message.type = 'deleted'; delete item.message.media; delete item.raw; event(state, 'message.deleted', { id });
        }
      }
      if (type === 'reactions') for (const update of payload) {
        const id = normalize({ key: update.key })?.id; const stored = state.messages[id];
        if (!stored || stored.message.type === 'deleted') continue;
        const actor = String(update.reaction?.key?.participant || update.reaction?.key?.remoteJid || '').slice(0, 200);
        const value = String(update.reaction?.text || '').slice(0, 32);
        stored.reactions ||= {};
        if (Object.hasOwn(stored.reactions, actor) && stored.reactions[actor] === value) continue;
        stored.reactions[actor] = value;
        const actors = Object.keys(stored.reactions); if (actors.length > 100) delete stored.reactions[actors[0]];
        event(state, 'message.reaction', { id, text: value });
      }
    });
  }
  status(e) {
    return { account_id: e.id, status: e.status, authenticated: !!e.data.auth?.creds?.registered, history_coverage: 'partial',
      ...(e.status === 'connected' && e.socket ? { link_id: e.data.link_id } : {}),
      ...(e.qr && e.qr.expires_at > Date.now() ? { qr: e.qr } : {}),
      ...(e.pairing && e.pairing.expires_at > Date.now() ? { pairing: { ...e.pairing } } : {}) };
  }
  async pairingCode(id, input) {
    const phone = pairingPhone(input);
    const e = await this.entry(id, true);
    if (e.data.auth?.creds?.registered || e.status === 'connected') throw new Fault(409, 'already_authenticated');
    if (e.loginMode === 'qr' && (e.socket || e.timer || e.qr)) throw new Fault(409, 'qr_in_progress');
    if (e.pairingBusy || Date.now() < (e.pairingNextAt || 0)) throw new Fault(429, 'pairing_rate_limited');
    const requestedEpoch = e.epoch;
    e.pairingBusy = true; e.pairingNextAt = Date.now() + PAIRING_COOLDOWN_MS;
    try {
      return await this.operation(e, async () => {
        if (e.failed) throw new Fault(503, 'storage_unavailable');
        if (e.epoch !== requestedEpoch) throw new Fault(409, 'pairing_cancelled');
        if (e.data.auth?.creds?.registered || e.status === 'connected') throw new Fault(409, 'already_authenticated');
        if (e.loginMode === 'qr' && (e.socket || e.timer || e.qr)) throw new Fault(409, 'qr_in_progress');
        this.stop(e); e.loginMode = 'pairing'; const preparingEpoch = e.epoch;
        await this.mutate(e, state => resetLink(state, this.auth()));
        if (e.epoch !== preparingEpoch || this.closed) throw new Fault(409, 'pairing_cancelled');
        e.desired = true; e.attempt = 0; await this.launch(e);
        if (!e.socket?.requestPairingCode) { e.desired = false; this.stop(e); e.status = 'pairing_failed'; throw new Fault(503, 'pairing_unavailable'); }
        const epoch = e.epoch; let timeout;
        try {
          const canceled = new Promise((_, reject) => { e.cancelPairing = () => reject(new Fault(409, 'pairing_cancelled')); });
          const expired = new Promise((_, reject) => { timeout = setTimeout(() => reject(new Fault(504, 'pairing_timeout')), PAIRING_TIMEOUT_MS); timeout.unref(); });
          e.status = 'pairing_requesting';
          const code = await Promise.race([e.socket.requestPairingCode(phone), canceled, expired]);
          if (e.epoch !== epoch || !e.desired || this.closed) throw new Fault(409, 'pairing_cancelled');
          if (!validPairingCode(code)) throw new Fault(502, 'pairing_invalid_response');
          e.pairing = { code, phone_masked: maskedPhone(phone), expires_at: Date.now() + PAIRING_TTL_MS };
          e.status = 'pairing_required';
          e.pairingTimer = setTimeout(() => { if (e.epoch === epoch) { e.desired = false; this.stop(e); e.status = 'pairing_expired'; } }, PAIRING_TTL_MS);
          e.pairingTimer.unref();
          return this.status(e);
        } catch (error) {
          if (e.epoch === epoch) { e.desired = false; this.stop(e); e.status = 'pairing_failed'; }
          throw error instanceof Fault ? error : new Fault(503, 'pairing_unavailable');
        } finally { clearTimeout(timeout); if (e.epoch === epoch) e.cancelPairing = null; }
      });
    } finally { e.pairingBusy = false; }
  }
  async connect(id) {
    const e = await this.entry(id, true);
    const requestedEpoch = e.epoch;
    if (e.pairingBusy || e.pairing) throw new Fault(409, 'pairing_in_progress');
    return this.operation(e, async () => {
      if (e.pairingBusy || e.pairing) throw new Fault(409, 'pairing_in_progress');
      e.loginMode = 'qr';
      if (e.failed) throw new Fault(503, 'storage_unavailable');
      if (e.socket || e.timer) return this.status(e);
      if (requestedEpoch !== e.epoch) throw new Fault(409, 'session_invalidated');
      if (!e.data.auth || !e.data.resume) await this.mutate(e, state => {
        if (!state.auth) resetLink(state, this.auth());
        state.resume = true;
      });
      if (requestedEpoch !== e.epoch) throw new Fault(409, 'session_invalidated');
      if (this.closed) throw new Fault(503, 'adapter_stopped');
      e.desired = true; e.attempt = 0; await this.launch(e); return this.status(e);
    });
  }
  async disconnect(id, logout = false) {
    const e = await this.entry(id);
    e.desired = false; const socket = e.socket; this.stop(e, !logout);
    e.status = 'disconnected';
    return this.operation(e, async () => {
      let revoked = false;
      if (logout && socket) {
        let timer;
        try { await Promise.race([socket.logout(), new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('logout_timeout')), 5000); timer.unref(); })]); revoked = true; }
        catch {} finally { clearTimeout(timer); socket.stop(); }
      }
      await this.mutate(e, state => { if (logout) resetLink(state); state.resume = false; event(state, logout ? 'session.logged_out' : 'session.disconnected', {}); });
      e.status = logout ? 'logged_out' : 'disconnected';
      return { ...this.status(e), ...(logout ? { remote_revoked: revoked } : {}) };
    });
  }
  async restore() {
    for (const id of await this.store.ids()) {
      if (this.closed || this.entries.size >= this.maxLoaded) break;
      const data = await this.store.load(id);
      if (data?.auth && data.resume) {
        const e = await this.entry(id); e.desired = true; await this.launch(e);
      }
    }
  }
  async expire() {
    for (const [id, e] of this.entries) {
      if (e.evicting || e.desired || e.socket || e.timer || e.pending || Date.now() - e.used <= this.idleMs) continue;
      e.evicting = true; this.stop(e); await e.incoming; await e.queue; this.entries.delete(id);
    }
  }
  close() {
    if (this.closing) return this.closing;
    this.closed = true; clearInterval(this.sweep);
    this.closing = (async () => {
      await Promise.allSettled(this.loading.values());
      for (const e of this.entries.values()) {
        e.desired = false; this.stop(e); await e.ops; await e.launching; await e.incoming; await e.queue; this.stop(e);
      }
      await this.store.close();
    })();
    return this.closing;
  }
}
