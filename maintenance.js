import { mkdir, lstat, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { Vault, Fault, cloneState } from './store.js';

// Offline only: exclusive locks protect both volumes. Destination must be new.
// Re-encryption provides backup, restore, migration and key rotation without
// rewriting the source. No plaintext snapshots or key values are logged.
export async function transferVault(source, destination, oldKey, newKey = oldKey, Storage = Vault) {
  source = path.resolve(source); destination = path.resolve(destination);
  if (source === destination || destination.startsWith(`${source}${path.sep}`) || source.startsWith(`${destination}${path.sep}`)) throw new Fault(400, 'overlapping_volumes');
  const sourceStat = await lstat(source);
  if (!sourceStat.isDirectory() || sourceStat.isSymbolicLink()) throw new Fault(400, 'unsafe_source');
  const from = new Storage(source, oldKey); let to; let made = false;
  try {
    await from.init();
    // Non-recursive mkdir rejects an existing destination, including symlinks.
    await mkdir(destination, { mode: 0o700 }); made = true;
    to = new Storage(destination, newKey); await to.init();
    const ids = await from.ids();
    for (const id of ids) {
      const original = await from.load(id);
      await to.save(id, original);
      const restored = await to.load(id);
      if (JSON.stringify(cloneState(original)) !== JSON.stringify(cloneState(restored))) throw new Fault(503, 'verification_failed');
    }
    const manifest = { format: `${from.format}/v1`, accounts: ids.length, verified: true, created_at: new Date().toISOString() };
    await writeFile(path.join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2), { flag: 'wx', mode: 0o600 });
    return manifest;
  } catch (error) {
    // A partial destination is deliberately retained, never reported as complete.
    if (made) await writeFile(path.join(destination, 'INCOMPLETE'), 'Transfer failed. Do not activate this volume.\n', { mode: 0o600 }).catch(() => {});
    throw error;
  } finally {
    await to?.close(); await from.close();
  }
}
async function keyFile(filename) {
  const stat = await lstat(filename);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.size > 256) throw new Fault(400, 'unsafe_key_file');
  const hex = (await readFile(filename, 'utf8')).trim();
  if (!/^[a-fA-F0-9]{64}$/.test(hex)) throw new Fault(400, 'invalid_key_file');
  return Buffer.from(hex, 'hex');
}
export async function runTransfer(transfer = transferVault) {
  const [source, destination, oldFile, newFile, ...extra] = process.argv.slice(2);
  try {
    if (!source || !destination || !oldFile || extra.length) throw new Fault(400, 'usage_transfer_source_destination_old_key_file_optional_new_key_file');
    const oldKey = await keyFile(oldFile); const newKey = newFile ? await keyFile(newFile) : oldKey;
    try { console.log(JSON.stringify(await transfer(source, destination, oldKey, newKey))); }
    finally { oldKey.fill(0); if (newKey !== oldKey) newKey.fill(0); }
  } catch (error) { console.error(JSON.stringify({ error: error instanceof Fault ? error.code : 'transfer_failed' })); process.exitCode = 1; }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await runTransfer();
}
