import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from 'node:crypto';
import { constants } from 'node:fs';
import { mkdir, open, rename, unlink, lstat, readdir } from 'node:fs/promises';
import path from 'node:path';

import { Fault } from './fault.js';
export { Fault };
export function accountId(value) {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9_-]{1,80}$/.test(value)) throw new Fault(400, 'invalid_account_id');
  return value;
}
export const serial = () => {
  let tail = Promise.resolve();
  return fn => { const run = tail.then(fn); tail = run.catch(() => {}); return run; };
};
const replacer = (_, v) => v instanceof Uint8Array ? { type: 'Buffer', data: [...v] } : v;
const reviver = (_, v) => v?.type === 'Buffer' && Array.isArray(v.data) ? Buffer.from(v.data) : v;

export const cloneState = value => JSON.parse(JSON.stringify(value, replacer), reviver);

// One encrypted snapshot per account: auth, messages, events and write intents
// share one atomic commit. Only one process may own this directory.
export class Vault {
  constructor(directory, masterKey, { maxBytes = 48 * 1024 * 1024 } = {}) {
    if (!Buffer.isBuffer(masterKey) || masterKey.length !== 32) throw new Fault(500, 'invalid_storage_key');
    this.directory = path.resolve(directory);
    this.key = masterKey;
    this.maxBytes = maxBytes;
    this.queues = new Map();
    this.lock = null;
  }
  async init() {
    await mkdir(this.directory, { recursive: true, mode: 0o700 });
    const stat = await lstat(this.directory);
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077)) throw new Fault(500, 'unsafe_data_directory');
    try {
      this.lock = await open(path.join(this.directory, '.lock'), constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      await this.lock.writeFile(String(process.pid));
      await this.lock.sync();
    } catch { throw new Fault(503, 'data_directory_locked'); }
    return this;
  }
  filename(id) { return path.join(this.directory, `${accountId(id)}.enc`); }
  get format() { return 'whatsapp-bridge'; }
  derive(id) { return hkdfSync('sha256', this.key, Buffer.from(id), Buffer.from(`${this.format}/v1`), 32); }
  async load(id) {
    let handle;
    try {
      handle = await open(this.filename(id), constants.O_RDONLY | constants.O_NOFOLLOW);
      const stat = await handle.stat();
      if (!stat.isFile() || stat.size > this.maxBytes + 64 || (stat.mode & 0o077)) throw new Error('unsafe');
      const bytes = await handle.readFile();
      if (bytes[0] !== 1 || bytes.length < 30) throw new Error('version');
      const decipher = createDecipheriv('aes-256-gcm', this.derive(id), bytes.subarray(1, 13));
      decipher.setAAD(Buffer.from(`${this.format}:v1:${id}`));
      decipher.setAuthTag(bytes.subarray(13, 29));
      const plain = Buffer.concat([decipher.update(bytes.subarray(29)), decipher.final()]);
      return JSON.parse(plain.toString('utf8'), reviver);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw new Fault(503, 'storage_unreadable');
    } finally { await handle?.close(); }
  }
  async save(id, state) {
    const bytes = Buffer.from(JSON.stringify(state, replacer));
    if (bytes.length > this.maxBytes) throw new Fault(507, 'account_storage_limit');
    const nonce = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.derive(id), nonce);
    cipher.setAAD(Buffer.from(`${this.format}:v1:${id}`));
    const body = Buffer.concat([cipher.update(bytes), cipher.final()]);
    const output = Buffer.concat([Buffer.from([1]), nonce, cipher.getAuthTag(), body]);
    const temporary = `${this.filename(id)}.${randomBytes(8).toString('hex')}.tmp`;
    let handle;
    try {
      handle = await open(temporary, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600);
      await handle.writeFile(output); await handle.sync(); await handle.close(); handle = null;
      await rename(temporary, this.filename(id));
      const dir = await open(this.directory, constants.O_RDONLY);
      try { await dir.sync(); } finally { await dir.close(); }
    } catch { throw new Fault(507, 'storage_write_failed'); }
    finally { await handle?.close(); await unlink(temporary).catch(() => {}); }
  }
  async ids() {
    return (await readdir(this.directory)).filter(n => /^[a-zA-Z0-9_-]{1,80}\.enc$/.test(n)).map(n => n.slice(0, -4));
  }
  async close() {
    if (!this.lock) return;
    await this.lock.close(); this.lock = null;
    await unlink(path.join(this.directory, '.lock'));
  }
}
