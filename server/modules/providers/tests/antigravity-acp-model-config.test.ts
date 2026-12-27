import assert from 'node:assert/strict';
import test from 'node:test';

import { AntigravityAcpModelConfig } from '../list/antigravity/antigravity-acp-model-config.js';

const signal = new AbortController().signal;
const choice = (value: string) => ({ name: value.toUpperCase(), value });
const model = (currentValue: string) => ({ id: 'model', type: 'select', currentValue, options: [
  null, 42, { group: 'one', name: 'Models', options: [choice('alpha'), choice('beta'), choice('beta')] },
] });
const levels = (currentValue: string, values: string[]) => ({
  id: 'thought_level', type: 'select', currentValue, options: values.map(choice),
});
const legacy = { currentModelId: 'alpha', availableModels: ['alpha', 'beta-high'].map(modelId => ({ modelId })) };
const unsupported = Object.assign(new Error('Unknown method'), { code: -32601 });

/** Unit mock delivers result at the same synchronous boundary as the ACP client. */
function selectWithResponse(
  config: AntigravityAcpModelConfig,
  sessionId: string,
  request: (method: string, params: Record<string, string>) => Promise<unknown>,
  signal: AbortSignal,
  selection: Parameters<AntigravityAcpModelConfig['select']>[3],
) {
  return config.select(sessionId, async (method, params, onSuccess) => {
    const result = await request(method, params);
    onSuccess(result);
    return result;
  }, signal, selection);
}

test('config model switching refreshes levels before applying effort; never uses another session snapshot', async () => {
  const snapshot = new AntigravityAcpModelConfig({ models: legacy, configOptions: [model('alpha'), levels('low', ['low'])] });
  const other = new AntigravityAcpModelConfig({ configOptions: [model('alpha'), levels('slow', ['slow'])] });
  assert.deepEqual(snapshot.catalog()?.OPTIONS.map(row => [row.value, row.effort?.values.map(v => v.value)]),
    [['alpha', ['low']], ['beta', undefined]]);
  const calls: string[] = [];
  const changed = await selectWithResponse(snapshot, 'abc', async (method, { configId, value, sessionId }) => {
    assert.equal(method, 'session/set_config_option'); assert.equal(sessionId, 'abc');
    calls.push(configId + ':' + value);
    return { configOptions: [model('beta'), levels(configId === 'model' ? 'low' : value, ['low', 'high'])] };
  }, signal, { model: 'beta', legacy: 'beta-high', effort: 'high' });
  assert.deepEqual(calls, ['model:beta', 'thought_level:high']);
  assert.equal(changed.changed, true);
  assert.equal(snapshot.catalog()?.OPTIONS[1]?.effort?.default, 'high');
  assert.equal(other.currentModelId, 'alpha');
  assert.equal(other.catalog()?.OPTIONS[0]?.effort?.default, 'slow');
  await selectWithResponse(snapshot, 'abc', async () => assert.fail('same selection resubmitted'), signal, { model: 'beta', effort: 'high' });
});

test('legacy engine or -32601 explicit downgrade uses only a matching verified legacy model', async () => {
  for (const modern of [false, true]) {
    const snapshot = new AntigravityAcpModelConfig({ models: legacy,
      configOptions: modern ? [model('alpha'), levels('low', ['low', 'high'])] : [] });
    const calls: string[] = [];
    await selectWithResponse(snapshot, 's', async (method, params) => {
      calls.push(method);
      if (method === 'session/set_config_option') throw unsupported;
      assert.equal(params.modelId, 'beta-high');
      return {};
    }, signal, { model: 'beta', legacy: 'beta-high', effort: 'high' });
    assert.equal(snapshot.currentModelId, 'beta-high');
    assert.deepEqual(calls, modern ? ['session/set_config_option', 'session/set_model'] : ['session/set_model']);
  }
});

test('malformed, ambiguous, unsupported or rejected selection does not report success or retry blindly', async () => {
  const malformed = new AntigravityAcpModelConfig({ configOptions: [{ id: 'unrelated' },
    { id: 'model', type: 'boolean', options: [choice('bad')] },
    { id: 'model', type: 'select', options: [null, { value: [] }] }] });
  assert.equal(malformed.catalog(), null);
  for (const result of [null, { configOptions: [model('alpha')] }, new Error('rejected')]) {
    const config = new AntigravityAcpModelConfig({ models: legacy, configOptions: [model('alpha')] });
    const methods: string[] = [];
    await assert.rejects(selectWithResponse(config, 's', async method => { methods.push(method); if (result instanceof Error) throw result; return result; },
      signal, { model: 'beta', legacy: 'beta' }));
    assert.notEqual(config.currentModelId, 'beta');
    assert.deepEqual(methods, ['session/set_config_option']);
  }
  const config = new AntigravityAcpModelConfig({ configOptions: [model('alpha'), levels('low', ['low'])] });
  await assert.rejects(selectWithResponse(config, 's', async () => assert.fail(), signal, { model: 'alpha', effort: 'invalid' }), /not available/);
  await assert.rejects(selectWithResponse(config, 's', async () => assert.fail(), signal, { model: 'nonexistent' }), /not available/);
});

test('abort between acknowledged model and level prevents the second request', async () => {
  const abort = new AbortController();
  const config = new AntigravityAcpModelConfig({ configOptions: [model('alpha'), levels('low', ['low'])] });
  const calls: string[] = [];
  await assert.rejects(selectWithResponse(config, 's', async (_method, { configId }) => {
    calls.push(configId); abort.abort();
    return { configOptions: [model('beta'), levels('low', ['low', 'high'])] };
  }, abort.signal, { model: 'beta', effort: 'high' }), /abort/i);
  assert.deepEqual(calls, ['model']);
});

test('changed model drops the previous independent effort: never quietly apply stale levels', async () => {
  const cfg = new AntigravityAcpModelConfig({ configOptions: [model('alpha'), levels('high', ['high'])] });
  const calls: string[] = [];
  await assert.rejects(selectWithResponse(cfg, 's', async (_method, { configId }) => {
    calls.push(configId);
    return { configOptions: [model('beta')] };
  }, signal, { model: 'beta', effort: 'high' }), /did not advertise/);
  assert.deepEqual(calls, ['model']);
});

test('an old engine with no config RPC may encode the independently requested effort in an advertised legacy model ID', async () => {
  const cfg = new AntigravityAcpModelConfig({ models: legacy, configOptions: [model('beta'), levels('low', ['low', 'high'])] });
  const calls: string[] = [];
  await selectWithResponse(cfg, 's', async (method, params) => {
    calls.push(method);
    if (method === 'session/set_config_option') throw unsupported;
    assert.equal(params.modelId, 'beta-high');
    return {};
  }, signal, { model: 'beta', effort: 'high' });
  assert.deepEqual(calls, ['session/set_config_option', 'session/set_model']);
  assert.equal(cfg.currentModelId, 'beta-high');
});

test('hybrid legacy model switch requires newly advertised levels, including on retries', async () => {
  const models = { currentModelId: 'alpha', availableModels: ['alpha', 'beta'].map(modelId => ({ modelId })) };
  for (const refreshed of [true, false]) {
    const cfg = new AntigravityAcpModelConfig({ models, configOptions: [levels('low', ['low', 'high'])] });
    const calls: string[] = [];
    const select = () => selectWithResponse(cfg, 's', async method => {
      calls.push(method);
      if (method === 'session/set_model') return refreshed ? { configOptions: [levels('low', ['low', 'high'])] } : {};
      return { configOptions: [levels('high', ['low', 'high'])] };
    }, signal, { model: 'beta', effort: 'high' });
    if (refreshed) {
      await select();
      assert.deepEqual(calls, ['session/set_model', 'session/set_config_option']);
    } else {
      await assert.rejects(select(), /did not advertise/);
      await assert.rejects(select(), /did not advertise/);
      assert.deepEqual(calls, ['session/set_model']);
    }
  }
});

test('only advertises effort identifiers accepted by the active-effort API', () => {
  const allowed = 'x'.repeat(32);
  const oversized = 'x'.repeat(33);
  const cfg = new AntigravityAcpModelConfig({configOptions: [model('alpha'), levels(oversized, [allowed, oversized])]});
  const effort = cfg.catalog()?.OPTIONS[0].effort;
  assert.deepEqual(effort?.values.map(row => row.value), [allowed]);
  assert.equal(effort?.default, undefined);
});

test('pre-prompt verification pins only actually confirmed dimensions without more requests', async () => {
  const old = new AntigravityAcpModelConfig({ models: { currentModelId: 'alpha' } });
  const unadvertised = await selectWithResponse(old, 's', async () => assert.fail('unadvertised selection wrote an RPC'),
    signal, { model: 'beta', effort: 'high' });
  old.update([model('beta'), levels('low', ['low', 'high'])]);
  assert.doesNotThrow(unadvertised.verifyBeforePrompt, 'unknown legacy capabilities retain best effort');

  const cfg = new AntigravityAcpModelConfig({ configOptions: [model('beta'), levels('high', ['low', 'high'])] });
  const selected = await selectWithResponse(cfg, 's', async () => assert.fail('already confirmed'), signal, { model: 'beta', effort: 'high' });
  assert.doesNotThrow(selected.verifyBeforePrompt);
  cfg.update([model('beta'), levels('low', ['low', 'high'])]);
  assert.throws(selected.verifyBeforePrompt, /selected effort/);
  cfg.update([levels('high', ['low', 'high'])]);
  assert.throws(selected.verifyBeforePrompt, /selected model/);

  const encoded = new AntigravityAcpModelConfig({ models: legacy });
  const legacySelected = await selectWithResponse(encoded, 's', async () => ({}), signal, { model: 'beta', effort: 'high', legacy: 'beta-high' });
  assert.doesNotThrow(legacySelected.verifyBeforePrompt);
  encoded.update([model('alpha')]);
  assert.throws(legacySelected.verifyBeforePrompt, /selected model/);
});
