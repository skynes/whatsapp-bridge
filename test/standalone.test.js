import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

test('standalone process serves authenticated requests with no linked accounts', { timeout: 20000 }, async context => {
  const directory = await mkdtemp(join(tmpdir(), 'bridge-test-'));

  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const port = probe.address().port;
  await new Promise(resolve => probe.close(resolve));
  const token = randomBytes(32).toString('hex');
  const child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], {
    cwd: directory, stdio: ['ignore', 'pipe', 'pipe'],
    env: { PORT: String(port), HOME: directory, PATH: process.env.PATH,
      API_TOKEN: token, SESSION_KEY: randomBytes(32).toString('base64'), DATA_DIR: directory }
  });
  const exited = once(child, 'exit');
  context.after(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await exited;
    await rm(directory, { recursive: true, force: true });
  });
  let failure = '';
  child.stderr.on('data', chunk => { failure += chunk; });
  await Promise.race([once(child.stdout, 'data'), exited.then(() => { throw new Error(`Startup failed: ${failure}`); })]);
  const url = `http://127.0.0.1:${port}`;
  const headers = { authorization: `Bearer ${token}` };
  assert.equal((await fetch(`${url}/ready`)).status, 401);
  const ready = await fetch(`${url}/ready`, { headers });
  assert.equal(ready.status, 200);
  assert.deepEqual(await ready.json(), { ready: true, connected_accounts: 0 });
  const capabilities = await fetch(`${url}/v1/capabilities`, { headers });
  assert.equal((await capabilities.json()).mode, 'unofficial_linked_device');
  child.kill('SIGTERM');
  const [code] = await exited;
  assert.equal(code, 0, failure);
});
