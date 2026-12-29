import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import express from 'express';

import { ReportHub } from '../sherpa-tts/report-hub.js';
import { createVoiceRoutes } from '../voice.routes.js';

async function withVoiceApp(
  options: {
    userId?: number;
    isOwner?: boolean;
    commandImpl?: (action: string, modelId?: unknown) => Promise<unknown>;
    synthesizeImpl?: (text: string, sid: number, signal: AbortSignal) => Promise<Buffer>;
  } = {},
) {
  const hub = new ReportHub();
  const wav = Buffer.alloc(64, 1);
  const localTts = {
    status: async () => ({ modelId: 'kokoro-multi-lang-v1_1', phase: 'ready' }),
    command: async (action: string, modelId?: unknown) =>
      options.commandImpl ? options.commandImpl(action, modelId) : { action, modelId },
    synthesize: async (text: string, sid: number, signal: AbortSignal) =>
      options.synthesizeImpl ? options.synthesizeImpl(text, sid, signal) : wav,
    claimReportAudio: async (owner: number, client: string, id: string, sid: number, signal: AbortSignal) => {
      const receipt = hub.claim(owner, client, id);
      const audio = options.synthesizeImpl
        ? await options.synthesizeImpl(receipt.text, sid, signal)
        : wav;
      if (!receipt.valid() || signal.aborted) throw Error('expired');
      return audio;
    },
  };

  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    if (options.userId !== undefined) {
      (req as express.Request & { user?: { id: number } }).user = { id: options.userId };
    }
    next();
  });
  app.use(
    '/api/voice',
    createVoiceRoutes({
      localTts: localTts as never,
      reportHub: hub,
      isFirstActiveUser: () => options.isOwner ?? true,
    }),
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const origin = `http://127.0.0.1:${address.port}`;

  const post = (pathname: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${origin}${pathname}`, {
      method: 'POST',
      headers: {
        Origin: origin,
        'Content-Type': 'application/json',
        ...headers,
      },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    });

  return {
    origin,
    hub,
    post,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('voice routes enforce origin, content-type, owner, and input validation', async (t) => {
  const env = await withVoiceApp({ userId: 1, isOwner: false });
  t.after(() => env.close());

  const statusRes = await fetch(`${env.origin}/api/voice/local-tts/status`);
  assert.equal(statusRes.status, 200);
  assert.equal(statusRes.headers.get('cache-control'), 'no-store');

  const noOrigin = await fetch(`${env.origin}/api/voice/local-tts/speech`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text: '你好', sid: 3 }),
  });
  assert.equal(noOrigin.status, 403);
  assert.deepEqual(await noOrigin.json(), { error: 'origin-required' });

  const badType = await env.post('/api/voice/local-tts/speech', 'plain', { 'Content-Type': 'text/plain' });
  assert.equal(badType.status, 415);
  assert.deepEqual(await badType.json(), { error: 'json-required' });

  const notOwner = await env.post('/api/voice/local-tts/model/download', {});
  assert.equal(notOwner.status, 403);
  assert.deepEqual(await notOwner.json(), { error: 'owner-required' });

  const badSpeech = await env.post('/api/voice/local-tts/speech', { text: '你好', sid: '3' });
  assert.equal(badSpeech.status, 400);
  assert.deepEqual(await badSpeech.json(), { error: 'invalid-input' });

  const okSpeech = await env.post('/api/voice/local-tts/speech', { text: '你好', sid: 3 });
  assert.equal(okSpeech.status, 200);
  assert.match(okSpeech.headers.get('content-type') ?? '', /audio\/wav/);
});

test('delivery routes validate client, id, phase, and sid before claiming a receipt', async (t) => {
  const env = await withVoiceApp({ userId: 7 });
  t.after(() => env.close());

  assert.equal((await env.post('/api/voice/local-tts/delivery/pulse', { client: '' })).status, 400);
  assert.equal((await env.post('/api/voice/local-tts/delivery/poll', { client: 123 })).status, 400);
  assert.equal((await env.post('/api/voice/local-tts/delivery/leave', {})).status, 400);
  assert.equal((await env.post('/api/voice/local-tts/delivery/ack', { client: 'c', id: 'i', phase: 'bogus' })).status, 400);
  assert.equal((await env.post('/api/voice/local-tts/delivery/unknown', {})).status, 404);

  // Register, poll, and finish a run to produce an offered receipt.
  const regRes = await env.post('/api/voice/local-tts/delivery/register', {});
  assert.equal(regRes.status, 200);
  const { client } = (await regRes.json()) as { client: string };

  const ctl = new AbortController();
  const pollPromise = env.hub.poll(7, client, true, ctl.signal);
  const run = env.hub.begin(7, () => true);
  run.finish('engine_completed');
  const offerId = await pollPromise;
  assert.ok(offerId);

  // Invalid sid must fail with 400 BEFORE claiming, leaving the offer claimable.
  const badClaim = await env.post('/api/voice/local-tts/delivery/claim', { client, id: offerId, sid: 'not-an-int' });
  assert.equal(badClaim.status, 400);
  assert.deepEqual(await badClaim.json(), { error: 'invalid-input' });

  // Subsequent valid claim with integer sid succeeds on the same offer!
  const okClaim = await env.post('/api/voice/local-tts/delivery/claim', { client, id: offerId, sid: 3 });
  assert.equal(okClaim.status, 200);
  assert.match(okClaim.headers.get('content-type') ?? '', /audio\/wav/);

  const okAck = await env.post('/api/voice/local-tts/delivery/ack', { client, id: offerId, phase: 'playing' });
  assert.equal(okAck.status, 204);
  ctl.abort();
});

test('delivery routes require an authenticated owner and map unsupported-text on claim', async (t) => {
  const noAuth = await withVoiceApp({});
  t.after(() => noAuth.close());
  assert.equal((await noAuth.post('/api/voice/local-tts/delivery/register', {})).status, 401);

  const unsupported = await withVoiceApp({
    userId: 9,
    synthesizeImpl: async () => {
      throw Error('unsupported-text');
    },
  });
  t.after(() => unsupported.close());
  const client = unsupported.hub.register(9);
  const ctl = new AbortController();
  const offerPromise = unsupported.hub.poll(9, client, true, ctl.signal);
  unsupported.hub.begin(9, () => true).finish('engine_completed');
  const id = (await offerPromise)!;
  const res = await unsupported.post('/api/voice/local-tts/delivery/claim', { client, id, sid: 0 });
  assert.equal(res.status, 409);
  assert.deepEqual(await res.json(), { error: 'unsupported-text' });
  ctl.abort();
});
