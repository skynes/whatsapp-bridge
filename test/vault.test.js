import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Vault } from '../store.js';
import { transferVault } from '../maintenance.js';

test('standalone snapshots survive offline transfer and reopen', async context => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-transfer-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, 'source'), target = join(root, 'target');
  const key = randomBytes(32), replacement = randomBytes(32);
  const original = await new Vault(source, key).init();
  try { await original.save('example', { marker: 'synthetic' }); } finally { await original.close(); }
  const manifest = await transferVault(source, target, key, replacement);
  assert.equal(manifest.format, 'whatsapp-bridge/v1');
  const restored = await new Vault(target, replacement).init();
  try { assert.deepEqual(await restored.load('example'), { marker: 'synthetic' }); } finally { await restored.close(); }
});
