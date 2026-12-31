import assert from 'node:assert/strict';
import test from 'node:test';

import { AntigravityAcpModelConfig } from '../list/antigravity/antigravity-acp-model-config.js';

const choices = (currentValue: string, level = 'low') => [
  { id: 'model', currentValue, options: [{ group: 'test', options: [{ value: 'a' }, { value: 'b' }] }] },
  { id: 'thought_level', currentValue: level, options: currentValue === 'a' ? [{ value: 'low' }] : [{ value: 'low' }, { value: 'high' }] },
];

test('ACP switches model before reading its levels and verifies broadcasts up to the prompt', async () => {
  const config = new AntigravityAcpModelConfig({ configOptions: choices('a') });
  const writes: unknown[] = [];
  const result = await config.select({
    async request(method, params, _timeout, accept) {
      assert.equal(method, 'session/set_config_option');
      writes.push(params);
      accept!({ configOptions: choices('b', writes.length === 1 ? 'low' : 'high') });
    },
  }, 's', 'b', 'high');
  assert.deepEqual(writes, [
    { sessionId: 's', configId: 'model', value: 'b' },
    { sessionId: 's', configId: 'thought_level', value: 'high' },
  ]);
  assert.equal(config.catalog()?.OPTIONS[0].effort, undefined);
  result.verifyBeforePrompt();
  config.update(choices('b'));
  assert.throws(result.verifyBeforePrompt, /confirm/);
});

test('no suffix guessing, legacy fallback, stale receipt or silent replacement', async () => {
  const config = new AntigravityAcpModelConfig({ configOptions: choices('a') });
  const client = { request: async () => assert.fail('must not write') };
  await assert.rejects(config.select(client, 's', 'a-low'), /unavailable/);
  await assert.rejects(config.select(client, 's', 'a', 'high'), /unavailable/);
  await assert.rejects(config.select({ async request() { throw new Error('-32601'); } }, 's', 'b'), /32601/);
  await assert.rejects(config.select({ async request(_method, _params, _timeout, accept) {
    accept!({ configOptions: choices('b') });
    config.update(choices('a'));
  } }, 's', 'b'), /confirm/);
  await assert.rejects(config.select({ async request(_method, _params, _timeout, accept) {
    accept!({});
  } }, 's', 'b'), /confirm/);
});

test('a model receipt cannot confirm a target removed from its options', async () => {
  const config = new AntigravityAcpModelConfig({ configOptions: choices('a') });
  await assert.rejects(config.select({
    async request(_method, _params, _timeout, accept) {
      accept!({ configOptions: [{ id: 'model', currentValue: 'b', options: [{ value: 'a' }] }] });
    },
  }, 's', 'b'), /confirm/);
});

test('passing default model without advertised configOptions is treated the same as undefined', async () => {
  const config = new AntigravityAcpModelConfig({});
  const client = { request: async () => assert.fail('must not write') };
  const result = await config.select(client, 's', 'default', 'default');
  assert.equal(result.changed, false);
  await assert.rejects(config.select(client, 's', 'explicit-model'), /did not advertise/);
});
