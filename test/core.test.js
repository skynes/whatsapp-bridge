import test from 'node:test';
import assert from 'node:assert/strict';
import { Fault, fresh, mediaInput, normalize, pairingPhone, purgeContent } from '../index.js';

test('normalizes ordinary text without exposing view-once content', () => {
  const key = { remoteJid: '12345@g.us', id: 'example' };
  const message = { conversation: 'Example' };
  assert.equal(normalize({ key, message }).text, 'Example');
  const hidden = normalize({ key, message: { viewOnceMessage: { message } } });
  assert.equal(hidden.type, 'unsupported');
  assert.equal(hidden.text, '');
});

test('validates inputs and expires content without a vault', () => {
  assert.throws(() => pairingPhone('invalid'), Fault);
  assert.throws(() => mediaInput({ type: 'unknown' }), Fault);
  const state = fresh();
  state.messages.example = { cached_at: 1 };
  assert.equal(purgeContent(state, 100, 10), true);
  assert.deepEqual(state.messages, {});
});
