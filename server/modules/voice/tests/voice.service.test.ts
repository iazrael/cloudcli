import assert from 'node:assert/strict';
import test from 'node:test';

import { createVoiceService } from '../voice.service.js';

const defaults = {
  baseUrl: 'https://voice.example/v1',
  apiKey: 'server-key',
  ttsModel: 'tts-1',
  ttsVoice: 'alloy',
};

test('reports whether the server-controlled backend is configured', () => {
  const service = createVoiceService({
    defaults: { ...defaults, baseUrl: '' },
    timeoutMs: 1_000,
    fetchBackend: async () => {
      throw new Error('fetch should not run');
    },
  });

  assert.deepEqual(service.getHealth(), { configured: false });
});

test('forwards the explicit TTS format and maps backend authentication failures', async () => {
  let requestBody = '';
  const service = createVoiceService({
    defaults,
    timeoutMs: 1_000,
    fetchBackend: async (_url, options) => {
      requestBody = String(options.body);
      return new Response('unauthorized', { status: 401 });
    },
  });

  const result = await service.synthesizeSpeech({
    text: 'Read this',
    overrides: { ttsFormat: 'wav' },
  });

  assert.deepEqual(JSON.parse(requestBody), {
    model: 'tts-1',
    voice: 'alloy',
    input: 'Read this',
    response_format: 'wav',
  });
  assert.deepEqual(result, {
    ok: false,
    status: 502,
    error: 'Voice backend rejected the request (check the API key).',
  });
});

test('blocks link-local metadata destinations before calling the fetch adapter', async () => {
  let fetchCalls = 0;
  const service = createVoiceService({
    defaults: { ...defaults, baseUrl: 'http://169.254.169.254/latest' },
    timeoutMs: 1_000,
    fetchBackend: async () => {
      fetchCalls += 1;
      return new Response();
    },
  });

  const result = await service.synthesizeSpeech({ text: 'hello', overrides: {} });

  assert.deepEqual(result, { ok: false, status: 400, error: 'Invalid voice backend URL.' });
  assert.equal(fetchCalls, 0);
});

test('manual TTS streams audio but obsolete batch transcription HTTP endpoint is absent', async () => {
  const { default: express } = await import('express');
  const { createVoiceRouter } = await import('../voice.routes.js');
  const app = express();
  let calls = 0;
  app.use(express.json());
  app.use('/api/voice', createVoiceRouter({ voiceService: createVoiceService({
    defaults,
    timeoutMs: 1_000,
    fetchBackend: async (url, options) => {
      calls++;
      assert.equal(url, 'https://voice.example/v1/audio/speech');
      assert.equal(JSON.parse(String(options.body)).input, 'hello');
      return new Response(Buffer.from([1, 2, 3]), { headers: { 'Content-Type': 'audio/mpeg' } });
    },
  }) }));
  const server = app.listen(0, '127.0.0.1');
  try {
    await new Promise<void>((resolve, reject) => {
      server.once('listening', resolve).once('error', reject);
    });
    const address = server.address();
    assert.ok(address && typeof address !== 'string');
    const base = `http://127.0.0.1:${address.port}/api/voice`;
    const old = await fetch(`${base}/transcribe`, { method: 'POST', body: new FormData() });
    assert.equal(old.status, 404);
    await old.text();
    assert.equal(calls, 0);
    const health = await fetch(`${base}/health`);
    assert.deepEqual(await health.json(), { configured: true });
    const tts = await fetch(`${base}/tts`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ text: 'hello' }),
    });
    assert.equal(tts.headers.get('content-type'), 'audio/mpeg');
    assert.equal(tts.headers.get('cache-control'), 'no-store');
    assert.deepEqual([...new Uint8Array(await tts.arrayBuffer())], [1, 2, 3]);
    assert.equal(calls, 1);
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});
