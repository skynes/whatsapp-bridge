import makeWASocket, { initAuthCreds, proto, DisconnectReason, downloadMediaMessage, Browsers } from '@whiskeysockets/baileys';
import pino from 'pino';
import QRCode from 'qrcode';
import { Fault } from './store.js';
import { messageId, content, LIMITS } from './model.js';

const logger = pino({ level: 'silent' });
export const newAuth = () => ({ creds: initAuthCreds(), keys: {} });
export async function qrImage(qr) {
  return QRCode.toDataURL(qr, { type: 'image/png', margin: 2, width: 320 });
}
export function keyStore(context) {
  const decode = (type, value) => type === 'app-state-sync-key' && value ? proto.Message.AppStateSyncKeyData.fromObject(value) : value;
  return {
    get: async (type, ids) => {
      const values = context.current().auth?.keys[type] || {};
      return Object.fromEntries(ids.filter(id => values[id] != null).map(id => [id, decode(type, values[id])]));
    },
    set: updates => context.mutate(state => {
      if (!state.auth) throw new Fault(409, 'session_invalidated');
      for (const [type, values] of Object.entries(updates)) {
        const bucket = state.auth.keys[type] ||= {};
        for (const [id, value] of Object.entries(values)) {
          if (value == null) delete bucket[id]; else bucket[id] = value;
        }
      }
    }),
    clear: () => context.mutate(state => { if (state.auth) state.auth.keys = {}; }),
    async *list(type) { for (const [id, value] of Object.entries(context.current().auth?.keys[type] || {})) yield [id, decode(type, value)]; },
    async *listIds(type) { for (const id of Object.keys(context.current().auth?.keys[type] || {})) yield id; }
  };
}

export async function createProvider(context, makeSocket = makeWASocket, download = downloadMediaMessage) {
  const downloads = new Set();
  const socket = makeSocket({
    auth: { creds: { ...context.current().auth.creds }, keys: keyStore(context) }, logger,
    browser: Browsers.ubuntu('Chrome'), markOnlineOnConnect: false,
    syncFullHistory: false, generateHighQualityLinkPreview: false,
    connectTimeoutMs: 20000, defaultQueryTimeoutMs: 20000,
    shouldIgnoreJid: id => id === 'status@broadcast' || id.endsWith('@newsletter'),
    getMessage: async key => context.current().messages[messageId(key)]?.raw?.message
  });
  let stopped = false, pairingReady = false;
  const pairingWaiters = new Set();
  const deliver = (type, data) => { if (!stopped) context.emit(type, data); };
  socket.ev.on('creds.update', update => { const { pairingCode, ...safe } = update; deliver('credentials', safe); });
  socket.ev.on('connection.update', update => {
    if (update.qr) { pairingReady = true; for (const waiter of pairingWaiters) waiter.resolve(); pairingWaiters.clear(); deliver('qr', update.qr); }
    if (update.isNewLogin) deliver('paired', {});
    if (update.connection === 'open') deliver('connected', {});
    if (update.connection === 'close') {
      const code = update.lastDisconnect?.error?.output?.statusCode;
      deliver('disconnected', { loggedOut: code === DisconnectReason.loggedOut || code === DisconnectReason.badSession, terminal: code === DisconnectReason.connectionReplaced || code === DisconnectReason.forbidden, restart: code === DisconnectReason.restartRequired });
    }
  });
  socket.ev.on('messaging-history.set', ({ chats, messages, contacts }) => { deliver('history', { chats, messages }); deliver('contacts', contacts || []); });
  socket.ev.on('contacts.upsert', updates => deliver('contacts', updates));
  socket.ev.on('contacts.update', updates => deliver('contacts', updates));
  socket.ev.on('chats.upsert', chats => deliver('chats', chats));
  socket.ev.on('chats.update', chats => deliver('chats', chats));
  socket.ev.on('messages.upsert', ({ messages, type }) => deliver('messages', { messages, live: type === 'notify' }));
  socket.ev.on('messages.update', updates => deliver('updates', updates));
  socket.ev.on('messages.delete', data => deliver('deletions', data));
  socket.ev.on('messages.reaction', updates => deliver('reactions', updates));
  return {
    async requestPairingCode(phone) {
      if (stopped) throw new Fault(409, 'session_invalidated');
      if (context.current().auth?.creds?.registered) throw new Fault(409, 'already_authenticated');
      if (!pairingReady) await new Promise((resolve, reject) => pairingWaiters.add({ resolve, reject }));
      if (stopped) throw new Fault(409, 'session_invalidated');
      return socket.requestPairingCode(phone);
    },
    async send(chatId, input, quoted, providerId) {
      const content = input.media ? {
        [input.media.type]: Buffer.from(input.media.data_base64, 'base64'),
        mimetype: input.media.mime_type, fileName: input.media.filename,
        ...(input.media.type === 'audio' ? { ptt: !!input.media.voice } : { caption: input.text || '' }),
        // Explicit thumbnail prevents invoking optional ffmpeg/sharp helpers.
        ...(['image', 'video'].includes(input.media.type) ? { jpegThumbnail: Buffer.alloc(0) } : {})
      } : { text: input.text, linkPreview: null };
      return socket.sendMessage(chatId, content, { quoted, messageId: providerId });
    },
    resolve: async phone => (await socket.onWhatsApp(phone))?.[0] || null,
    group: id => socket.groupMetadata(id),
    history: (count, key, timestamp) => socket.fetchMessageHistory(count, key, timestamp),
    forward: (chat, raw, providerId) => socket.sendMessage(chat, { forward: raw }, { messageId: providerId }),
    chatModify: (chat, change) => socket.chatModify(change, chat),
    edit: (chat, key, value) => socket.sendMessage(chat, { text: value, edit: key, linkPreview: null }),
    delete: (chat, key) => socket.sendMessage(chat, { delete: key }),
    reaction: (chat, key, value) => socket.sendMessage(chat, { react: { text: value, key } }),
    read: keys => socket.readMessages(keys),
    async presence(chat, value) { await socket.sendPresenceUpdate(value, chat); },
    async download(raw) {
      // Only WhatsApp-hosted media references from the synced message are accepted.
      const candidates = Object.values(content(raw));
      for (const value of candidates) {
        if (value && typeof value === 'object' && value.url) {
          let url;
          try { url = new URL(value.url); } catch { throw new Fault(400, 'invalid_media_reference'); }
          if (url.protocol !== 'https:' || url.username || url.password || url.port || !(url.hostname === 'mmg.whatsapp.net' || url.hostname.endsWith('.whatsapp.net'))) throw new Fault(400, 'invalid_media_reference');
        }
      }
      const controller = new AbortController(); downloads.add(controller);
      let stream;
      const cancel = () => { controller.abort(); stream?.destroy(new Fault(504, 'media_timeout')); };
      const timer = setTimeout(cancel, 30000); timer.unref();
      let size = 0; const chunks = [];
      try {
        stream = await download(raw, 'stream', { options: { signal: controller.signal } }, { logger, reuploadRequest: socket.updateMediaMessage });
        for await (const chunk of stream) {
          size += chunk.length;
          if (size > LIMITS.media) { controller.abort(); throw new Fault(413, 'media_too_large'); }
          chunks.push(chunk);
        }
        return Buffer.concat(chunks);
      } finally { clearTimeout(timer); controller.abort(); downloads.delete(controller); stream?.destroy(); }
    },
    async logout() { await socket.logout(); },
    stop() { stopped = true; for (const waiter of pairingWaiters) waiter.reject(new Fault(409, 'session_invalidated')); pairingWaiters.clear(); for (const controller of downloads) controller.abort(); socket.end(new Error('adapter_stopped')); }
  };
}
