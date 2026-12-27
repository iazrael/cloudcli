import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import test from 'node:test';

import express from 'express';
import jwtLib from 'jsonwebtoken';
import { WebSocket } from 'ws';

import type { VoiceServerMessage, VoiceReceipt, VoiceSubtitle } from '../../../../shared/protocol/voice.js';
import { VOICE_PROTOCOL, VOICE_MAX_TEXT_FRAME_BYTES } from '../../../../shared/protocol/voice.js';
import { createVoiceStreamGateway } from '../voice-stream.gateway.js';

process.env.DATABASE_PATH = ':memory:';
process.env.JWT_SECRET = 'isolated-voice-test-jwt';
process.env.VITE_IS_PLATFORM = 'false';
const { initializeDatabase, closeConnection, userDb, getConnection, voiceTurnReceiptsDb } = await import('@/modules/database/index.js');
const { authenticateToken, authenticateWebSocket } = await import('@/modules/auth/index.js');
const { createWebSocketServer } = await import('@/modules/websocket/index.js');
const { asrModelRoutes } = await import('../sherpa-asr/model.routes.js');
const { getSecureSameOriginRequestOrigin } = await import('@/shared/utils.js');

function requestId(): string { return `${Date.now()}-${randomUUID()}`; }
function frame(seq: number, samples = 640): Buffer {
  const buffer = Buffer.alloc(8 + samples * 2);
  buffer.writeUInt32LE(1, 0);
  buffer.writeUInt32LE(seq, 4);
  return buffer;
}

type Client = {
  ws: WebSocket;
  messages: VoiceServerMessage[];
  send(value: Record<string, unknown>): void;
  waitFor(predicate: (message: VoiceServerMessage) => boolean): Promise<VoiceServerMessage>;
};

async function connected(url: string, protocols: string[], origin: string): Promise<Client> {
  const ws = new WebSocket(url, protocols, { origin });
  const messages: VoiceServerMessage[] = [];
  ws.on('message', raw => messages.push(JSON.parse(raw.toString())));
  await once(ws, 'open');
  return {
    ws, messages,
    send(value) { ws.send(JSON.stringify(value)); },
    async waitFor(predicate) {
      for (let i = 0; i < 500; i++) {
        const result = messages.find(predicate);
        if (result) return result;
        await new Promise(resolve => setTimeout(resolve, 10));
      }
      throw new Error('expected voice message was not received');
    },
  };
}

async function setup() {
  await initializeDatabase();
  const user = userDb.createUser('voice-owner', 'hash');
  const other = userDb.createUser('voice-other', 'hash');
  const jwt = jwtLib.sign({ userId: Number(user.id), username: user.username }, process.env.JWT_SECRET!, { expiresIn: '10m' });
  const secondJwt = jwtLib.sign({ userId: Number(other.id), username: other.username }, process.env.JWT_SECRET!, { expiresIn: '10m' });
  const streams = new Map<string, (message: VoiceSubtitle) => void>();
  const errors = new Map<string, (message: string) => void>();
  let nativeFinal = 'hello 世界';
  let finishDelay = 0;
  let validationDelay = 0;
  let blockPush = false;
  const pushResolvers: Array<() => void> = [];
  let uncertain = false;
  let submitCount = 0;
  let allowLaunch = true;
  let onAfterConfirm: ((runId: string) => void) | null = null;
  // Every submitted content, and an optional override for the default
  // "transcript only" assertion so draft-merge tests can expect compositions.
  const submitTexts: string[] = [];
  let expectSubmitText: string | null = null;
  const gateway = createVoiceStreamGateway({
    isPlatform: false,
    native: {
      async open(id, subtitle, error) { streams.set(id, subtitle); errors.set(id, error); },
      async push(id) {
        if (blockPush) await new Promise<void>(resolve => { pushResolvers.push(resolve); });
        streams.get(id)?.({ type: 'partial', segment: 0, revision: 1, text: 'hello' });
      },
      async finish() { await new Promise(resolve => setTimeout(resolve, finishDelay)); return nativeFinal; },
      cancel(id) { streams.delete(id); errors.delete(id); },
    },
    async validate(input) {
      if (validationDelay) await new Promise(resolve => setTimeout(resolve, validationDelay));
      return input.sessionId === 'missing'
        ? { allowed: false, reason: 'missing_target' }
        : { allowed: true, context: { sessionId: input.sessionId } };
    },
    async submit(input) {
      if (!allowLaunch) return { accepted: false, reason: 'target_revoked' };
      assert.equal(input.context.sessionId, input.sessionId);
      submitTexts.push(input.text);
      assert.equal(input.text, expectSubmitText ?? nativeFinal.trim());
      const runId = randomUUID();
      assert.equal(input.onBeforeEngineLaunch({ appSessionId: 'wrong-target', runId }), false);
      assert.equal(input.onBeforeEngineLaunch({ appSessionId: input.sessionId, runId }), true);
      assert.equal(input.onBeforeEngineLaunch({ appSessionId: input.sessionId, runId: randomUUID() }), false);
      submitCount++;
      if (uncertain) throw new Error('worker lost result');
      input.onLaunchAccepted?.(runId);
      onAfterConfirm?.(runId);
      return { accepted: true, runId };
    },
  });
  const app = express();
  app.use('/api/voice/stream', authenticateToken, express.json(), gateway.router);
  app.use('/api/voice/asr', authenticateToken, express.json(), asrModelRoutes);
  const server = http.createServer(app);
  const generalWss = createWebSocketServer(server, {
    verifyClient: { isPlatform: false, authenticateWebSocket, denyRequest: headers => headers.host === 'preview.localhost' },
    chat: {} as never, shell: {} as never, getPluginPort: (() => null) as never,
    voice: gateway,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const url = origin.replace('http:', 'ws:') + '/ws/voice';
  const tokenUrl = origin + '/api/voice/stream/ticket';
  const clients = new Set<WebSocket>();
  async function ticket(token = jwt, from = origin) {
    const res = await fetch(tokenUrl, { method: 'POST', headers: { Authorization: `Bearer ${token}`, Origin: from } });
    assert.equal(res.status, 200);
    return (await res.json() as { ticket: string }).ticket;
  }
  async function connect(token = jwt): Promise<Client> {
    const client = await connected(url, [VOICE_PROTOCOL, 'ticket.' + await ticket(token)], origin);
    clients.add(client.ws);
    return client;
  }
  async function start(client: Client, sessionId = 'session-A', id = requestId()) {
    client.send({ type: 'start', v: 1, sessionId, clientRequestId: id, options: { model: 'mock' } });
    const ready = await client.waitFor(message => message.type === 'ready');
    return { id, turnId: (ready as { turnId: string }).turnId };
  }
  async function status(id: string, token = jwt): Promise<VoiceReceipt> {
    const res = await fetch(origin + '/api/voice/stream/status?clientRequestId=' + id, { headers: { Authorization: `Bearer ${token}` } });
    assert.equal(res.status, 200);
    return await res.json() as VoiceReceipt;
  }
  return {
    origin, url, tokenUrl, jwt, secondJwt, userId: Number(user.id), connect, ticket, start, status, gateway, streams, errors,
    set finishDelay(ms: number) { finishDelay = ms; },
    set validationDelay(ms: number) { validationDelay = ms; },
    set blockPush(value: boolean) { blockPush = value; },
    get blockedPushCount() { return pushResolvers.length; },
    releasePushes() { while (pushResolvers.length) pushResolvers.shift()?.(); },
    set nativeFinal(text: string) { nativeFinal = text; },
    set uncertain(value: boolean) { uncertain = value; },
    set allowLaunch(value: boolean) { allowLaunch = value; },
    set onAfterConfirm(value: ((runId: string) => void) | null) { onAfterConfirm = value; },
    set expectSubmitText(value: string | null) { expectSubmitText = value; },
    get submitTexts() { return submitTexts; },
    get submitCount() { return submitCount; },
    async stop() {
      gateway.shutdown();
      for (const client of clients) client.terminate();
      generalWss.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
      closeConnection();
    },
  };
}

function terminal(client: Client, state: VoiceReceipt['status']) {
  return client.waitFor(message => message.type === 'receipt' && message.status === state) as Promise<VoiceReceipt>;
}

test('voice requires same-origin authenticated one-use ticket; receipts are identity-scoped', async () => {
  const env = await setup();
  try {
    const noAuth = await fetch(env.tokenUrl, { method: 'POST', headers: { Origin: env.origin } });
    assert.equal(noAuth.status, 401);
    const crossOrigin = await fetch(env.tokenUrl, { method: 'POST', headers: { Origin: 'https://evil.invalid', Authorization: 'Bearer ' + env.jwt } });
    assert.equal(crossOrigin.status, 403);
    const ticket = await env.ticket();
    const wrongOrigin = () => connected(env.url, [VOICE_PROTOCOL, 'ticket.' + ticket], 'https://evil.invalid');
    await assert.rejects(wrongOrigin);
    const client = await connected(env.url, [VOICE_PROTOCOL, 'ticket.' + ticket], env.origin);
    await assert.rejects(() => connected(env.url, [VOICE_PROTOCOL, 'ticket.' + ticket], env.origin));
    const { id, turnId } = await env.start(client);
    client.send({ type: 'cancel', turnId });
    await terminal(client, 'cancelled');
    const stolen = await fetch(env.origin + '/api/voice/stream/status?clientRequestId=' + id, { headers: { Authorization: 'Bearer ' + env.secondJwt } });
    assert.equal(stolen.status, 404);
    client.ws.close();
  } finally { await env.stop(); }
});

test('finish drains short tail, survives disconnect, and many duplicate finish frames cannot launch again', async () => {
  const env = await setup();
  try {
    const client = await env.connect();
    const { id, turnId } = await env.start(client);
    client.ws.send(frame(0)); client.ws.send(frame(1, 123));
    env.finishDelay = 60;
    for (let i = 0; i < 100; i++) client.send({ type: 'finish', turnId, lastSeq: 1 });
    await terminal(client, 'finalizing');
    client.ws.terminate();
    await new Promise(resolve => setTimeout(resolve, 150));
    assert.equal(env.submitCount, 1);
    const receipt = await env.status(id);
    assert.equal(receipt.status, 'accepted'); assert.ok(receipt.runId);
    const retry = await env.connect();
    retry.send({ type: 'start', v: 1, sessionId: 'session-A', clientRequestId: id });
    assert.equal((await terminal(retry, 'accepted')).runId, receipt.runId);
    assert.equal(env.submitCount, 1);
    const rows = getConnection().prepare('SELECT * FROM voice_turn_receipts').all();
    assert.equal(JSON.stringify(rows).includes('hello'), false);
  } finally { await env.stop(); }
});

test('cancel, disconnect, bad sequence, bad tail, native crash, silence and revocation never submit', async () => {
  const env = await setup();
  try {
    for (const kind of ['cancel', 'disconnect', 'bad-seq', 'bad-tail', 'lost-tail', 'crash', 'silence', 'revocation'] as const) {
      const client = await env.connect();
      const { id, turnId } = await env.start(client);
      if (kind === 'disconnect') client.ws.terminate();
      else if (kind === 'cancel') {
        client.send({ type: 'cancel', turnId }); client.send({ type: 'finish', turnId, lastSeq: 0 });
      } else if (kind === 'bad-seq') client.ws.send(frame(1));
      else if (kind === 'bad-tail') { client.ws.send(frame(0, 99)); client.ws.send(frame(1)); }
      else if (kind === 'lost-tail') { client.ws.send(frame(0)); client.send({ type: 'finish', turnId, lastSeq: 1 }); }
      else if (kind === 'crash') env.errors.get(turnId)?.('worker-unavailable');
      else {
        if (kind === 'silence') env.nativeFinal = '';
        else { env.nativeFinal = 'a'; env.allowLaunch = false; }
        client.ws.send(frame(0));
        client.send({ type: 'finish', turnId, lastSeq: 0 });
      }
      const expected = ['disconnect', 'cancel'].includes(kind) ? 'cancelled' : ['silence','revocation'].includes(kind) ? 'rejected' : 'failed';
      if (kind !== 'disconnect') await terminal(client, expected as VoiceReceipt['status']);
      else await new Promise(resolve => setTimeout(resolve, 50));
      assert.equal((await env.status(id)).status, expected, kind);
      assert.equal(env.submitCount, 0, kind);
      assert.equal(env.streams.size, 0, kind);
      client.ws.close();
    }
  } finally { await env.stop(); }
});

test('one stream per user; uncertain receipts survive recovery and cannot repeat engine launch', async () => {
  const env = await setup();
  try {
    const client = await env.connect();
    const { id, turnId } = await env.start(client);
    const concurrent = await env.connect();
    concurrent.send({ type: 'start', v: 1, sessionId: 'session-B', clientRequestId: requestId() });
    assert.deepEqual(await concurrent.waitFor(m => m.type === 'error'), { type: 'error', code: 'voice_busy' });
    const second = await env.connect(env.secondJwt);
    const secondTurn = await env.start(second, 'session-C');
    assert.equal(env.streams.size, 2);
    second.send({ type: 'cancel', turnId: secondTurn.turnId }); await terminal(second, 'cancelled');
    env.uncertain = true;
    client.ws.send(frame(0)); client.send({ type: 'finish', turnId, lastSeq: 0 });
    const receipt = await terminal(client, 'uncertain');
    assert.equal(env.submitCount, 1);
    env.gateway.recover();
    assert.equal((await env.status(id)).runId, receipt.runId);
    const retry = await env.connect();
    retry.send({ type: 'start', v: 1, sessionId: 'session-A', clientRequestId: id });
    assert.equal((await terminal(retry, 'uncertain')).runId, receipt.runId);
    assert.equal(env.submitCount, 1);
    const abandoned: VoiceReceipt = { type: 'receipt', turnId: randomUUID(), clientRequestId: requestId(), sessionId: 'session-A', status: 'submitting' };
    voiceTurnReceiptsDb.create(env.userId, abandoned, Date.now());
    voiceTurnReceiptsDb.claimLaunch(env.userId, abandoned.turnId, 'prior-run');
    env.gateway.recover();
    assert.equal((await env.status(abandoned.clientRequestId)).status, 'uncertain');
  } finally { await env.stop(); }
});

test('failed recovery rolls back BOTH updates and a clean retry never relaunches', async () => {
  const env = await setup();
  try {
    const db = getConnection();
    const receipt = (status: 'active' | 'submitting'): VoiceReceipt => ({
      type: 'receipt', turnId: randomUUID(), clientRequestId: requestId(), sessionId: 's', status,
    });
    const a = receipt('active'), b = receipt('submitting');
    voiceTurnReceiptsDb.create(env.userId, a, Date.now()); voiceTurnReceiptsDb.create(env.userId, b, Date.now());
    voiceTurnReceiptsDb.claimLaunch(env.userId, b.turnId, 'already-launched');
    db.exec(`CREATE TEMP TRIGGER reject_uncertain BEFORE UPDATE OF status ON voice_turn_receipts
      WHEN NEW.status = 'uncertain' BEGIN SELECT RAISE(ABORT,'fixture interrupt'); END;`);
    assert.throws(() => env.gateway.recover(), /fixture interrupt/);
    assert.equal(voiceTurnReceiptsDb.find(env.userId, a.clientRequestId)?.status, 'active');
    assert.equal(voiceTurnReceiptsDb.find(env.userId, b.clientRequestId)?.status, 'submitting');
    db.exec('DROP TRIGGER reject_uncertain'); env.gateway.recover(); env.gateway.recover();
    assert.equal(voiceTurnReceiptsDb.find(env.userId, a.clientRequestId)?.status, 'failed');
    assert.equal(voiceTurnReceiptsDb.find(env.userId, b.clientRequestId)?.status, 'uncertain');
    assert.equal(env.submitCount, 0);
  } finally { await env.stop(); }
});

test('pending async validation is reserved, disconnect cancels before native admission, and expired IDs cannot reopen', async () => {
  const env = await setup();
  try {
    env.validationDelay = 200;
    const first = await env.connect();
    const pendingId = requestId();
    first.send({ type: 'start', v: 1, sessionId: 'session-A', clientRequestId: pendingId });
    for (let tries = 0; tries < 30 && !voiceTurnReceiptsDb.find(env.userId, pendingId); tries++)
      await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(voiceTurnReceiptsDb.find(env.userId, pendingId));
    const second = await env.connect();
    second.send({ type: 'start', v: 1, sessionId: 'session-B', clientRequestId: requestId() });
    assert.deepEqual(await second.waitFor(m => m.type === 'error'), { type: 'error', code: 'voice_busy' });
    first.ws.terminate();
    await new Promise(resolve => setTimeout(resolve, 250));
    assert.equal((await env.status(pendingId)).status, 'cancelled');
    assert.equal(env.streams.size, 0);
    second.send({ type: 'start', v: 1, sessionId: 'session-B', clientRequestId: `${Date.now() - 25 * 3600000}-${randomUUID()}` });
    assert.ok(await second.waitFor(m => m.type === 'error' && m.code === 'invalid_start'));
    assert.equal(env.submitCount, 0);
  } finally { await env.stop(); }
});

test('oversized voice payloads are rejected: oversized binary fails the turn, oversized text closes the socket', async () => {
  const env = await setup();
  try {
    // With the payload cap raised for draft-bearing finish frames, an oversized binary
    // frame reaches the audio validator and fails the turn instead of the socket; it
    // still can never reach a submission.
    const binary = await env.connect();
    const { id } = await env.start(binary);
    binary.ws.send(Buffer.alloc(8193));
    const failed = await terminal(binary, 'failed');
    assert.equal(failed.code, 'invalid_audio_frame');
    assert.equal((await env.status(id)).status, 'failed');
    assert.equal(env.submitCount, 0);
    binary.ws.close();

    // A text frame above the voice cap is still dropped at the ws layer (close 1009).
    const text = await env.connect();
    const { id: textId } = await env.start(text);
    text.ws.send(frame(0));
    const closed = once(text.ws, 'close');
    text.ws.send('x'.repeat(VOICE_MAX_TEXT_FRAME_BYTES + 1));
    const [code] = await closed;
    assert.equal(code, 1009);
    for (let i = 0; i < 40 && (await env.status(textId)).status !== 'cancelled'; i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.equal((await env.status(textId)).status, 'cancelled');
    assert.equal(env.submitCount, 0);
    // Existing non-voice gateway still uses ordinary JWT authentication.
    const ordinary = new WebSocket(env.url.replace('/ws/voice', '/unknown') + '?token=' + encodeURIComponent(env.jwt));
    await once(ordinary, 'open');
    await once(ordinary, 'close');
  } finally { await env.stop(); }
});

test('a finish draft merges into one plain message; invalid drafts fail without submission', async () => {
  const env = await setup();
  try {
    // The composed draft + transcript rides the existing text contract.
    env.expectSubmitText = '请检查这段代码：\nhello 世界';
    let client = await env.connect();
    let { id, turnId } = await env.start(client, 'session-draft');
    client.ws.send(frame(0));
    client.send({ type: 'finish', turnId, lastSeq: 0, draft: '请检查这段代码：' });
    // A second finish with a different draft cannot replace the frozen first one.
    client.send({ type: 'finish', turnId, lastSeq: 0, draft: 'DIFFERENT' });
    await terminal(client, 'accepted');
    assert.equal(env.submitCount, 1);
    assert.equal(env.submitTexts.at(-1), '请检查这段代码：\nhello 世界');
    client.ws.close();

    // A whitespace-only draft degrades to transcript-only.
    env.expectSubmitText = 'hello 世界';
    client = await env.connect();
    ({ id, turnId } = await env.start(client, 'session-draft'));
    client.ws.send(frame(0));
    client.send({ type: 'finish', turnId, lastSeq: 0, draft: '   \n\t' });
    await terminal(client, 'accepted');
    assert.equal(env.submitCount, 2);
    client.ws.close();
    env.expectSubmitText = null;

    // Non-string and over-long drafts fail the turn before the recognizer finishes;
    // nothing is submitted and the composer keeps both draft and transcript for retry.
    for (const [draft, code] of [[42, 'draft_invalid'], ['超'.repeat(32_769), 'draft_too_long']] as const) {
      client = await env.connect();
      ({ turnId } = await env.start(client, 'session-draft'));
      client.ws.send(frame(0));
      client.send({ type: 'finish', turnId, lastSeq: 0, draft });
      const receipt = await terminal(client, 'failed');
      assert.equal(receipt.code, code);
      client.ws.close();
    }
    assert.equal(env.submitCount, 2);

    // Silence with a draft still rejects as empty_audio before any submission.
    env.nativeFinal = '';
    client = await env.connect();
    ({ turnId } = await env.start(client, 'session-draft'));
    client.ws.send(frame(0));
    client.send({ type: 'finish', turnId, lastSeq: 0, draft: '带着草稿也不允许静音发送' });
    const silent = await terminal(client, 'rejected');
    assert.equal(silent.code, 'empty_audio');
    assert.equal(env.submitCount, 2);

    // The raw length is the bound: whitespace padding cannot smuggle extra characters
    // past a trimmed check.
    client = await env.connect();
    ({ turnId } = await env.start(client, 'session-draft'));
    client.ws.send(frame(0));
    client.send({ type: 'finish', turnId, lastSeq: 0, draft: `${' '.repeat(32_768)}x` });
    const padded = await terminal(client, 'failed');
    assert.equal(padded.code, 'draft_too_long');
    assert.equal(env.submitCount, 2);
    client.ws.close();

    // A draft of exactly the cap in raw characters passes the entry check.
    env.nativeFinal = 'hello 世界';
    env.expectSubmitText = `${'a'.repeat(32_768)}\nhello 世界`;
    client = await env.connect();
    ({ turnId } = await env.start(client, 'session-draft'));
    client.ws.send(frame(0));
    client.send({ type: 'finish', turnId, lastSeq: 0, draft: 'a'.repeat(32_768) });
    await terminal(client, 'accepted');
    assert.equal(env.submitTexts.at(-1), `${'a'.repeat(32_768)}\nhello 世界`);
    assert.equal(env.submitCount, 3);
  } finally { await env.stop(); }
});

test('model mutation rejects cross-origin and non-owner, and model activity is visible only to the owner', async (t) => {
  const env = await setup();
  try {
    for (const [token, origin, expected] of [
      [env.jwt, 'https://evil.invalid', 'origin-required'],
      [env.secondJwt, env.origin, 'owner-required'],
    ]) {
      const response = await fetch(env.origin + '/api/voice/asr/model/enable', {
        method: 'POST', headers: { Authorization: 'Bearer ' + token, Origin: origin, 'Content-Type': 'application/json' }, body: '{}',
      });
      assert.equal(response.status, 403);
      assert.deepEqual(await response.json(), { error: expected });
    }
    const { localAsr } = await import('../sherpa-asr/local-asr.service.js');
    t.mock.method(localAsr, 'status', async () => ({ status: 'ready', active: true }));
    for (const [token, expected] of [[env.jwt, true], [env.secondJwt, undefined]] as const) {
      const response = await fetch(env.origin + '/api/voice/asr/model', { headers: { Authorization: 'Bearer ' + token } });
      assert.equal(response.status, 200);
      assert.equal((await response.json() as {active?:boolean}).active, expected);
    }
    const invalid = await fetch(env.origin + '/api/voice/asr/model/enable', {
      method: 'POST', headers: { Authorization: 'Bearer ' + env.jwt, Origin: env.origin, 'Content-Type': 'application/json' }, body: JSON.stringify({modelId:{url:'invalid'}}),
    });
    assert.equal(invalid.status, 400);
    assert.deepEqual(await invalid.json(), { error: 'unknown-model' });
    assert.equal(getSecureSameOriginRequestOrigin({ host: 'localhost:3030', origin: 'https://main.example' }, 'https://main.example/foo'), 'https://main.example');
    assert.equal(getSecureSameOriginRequestOrigin({ host: 'localhost:3030', origin: 'https://evil.invalid', 'x-forwarded-host': 'evil.invalid' }, 'https://main.example'), null);
    assert.equal(getSecureSameOriginRequestOrigin({ host: '192.168.1.100:3030', origin: 'http://192.168.1.100:3030' }, ''), null);
  } finally { await env.stop(); }
});

test('recovery requires a matching acceptance, not just launch permission', async () => {
  const env = await setup();
  try {
    const receipt: VoiceReceipt = {type:'receipt', turnId:randomUUID(), clientRequestId:requestId(), sessionId:'session-A', status:'submitting'};
    voiceTurnReceiptsDb.create(env.userId, receipt, Date.now());
    voiceTurnReceiptsDb.claimLaunch(env.userId, receipt.turnId, 'run-A');
    assert.equal(voiceTurnReceiptsDb.confirmLaunch(env.userId, receipt.turnId, 'run-B'), false);
    assert.equal(voiceTurnReceiptsDb.confirmLaunch(env.userId, receipt.turnId, 'run-A'), true);
    // Acceptance is persisted atomically, so live status queries see accepted immediately without waiting for restart recovery.
    assert.equal((await env.status(receipt.clientRequestId)).status, 'accepted');
    env.gateway.recover();
    assert.equal((await env.status(receipt.clientRequestId)).status, 'accepted');
    assert.equal(env.submitCount, 0);
  } finally { await env.stop(); }
});

test('burst audio frames above 25 succeed and exceeding 300 reports audio_overload instead of invalid_audio_frame', async () => {
  const env = await setup();
  try {
    env.blockPush = true;
    const first = await env.connect();
    const { turnId } = await env.start(first, 'session-burst');
    for (let seq = 0; seq < 40; seq++) first.ws.send(frame(seq));
    for (let i = 0; i < 200 && env.blockedPushCount < 40; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.equal(env.blockedPushCount, 40);
    env.blockPush = false;
    env.releasePushes();
    first.send({ type: 'finish', turnId, lastSeq: 39 });
    const accepted = await first.waitFor(m => m.type === 'receipt' && m.status === 'accepted');
    assert.equal(accepted.type, 'receipt');
    first.ws.close();

    env.blockPush = true;
    const overloaded = await env.connect();
    await env.start(overloaded, 'session-overload');
    for (let seq = 0; seq <= 300; seq++) overloaded.ws.send(frame(seq));
    const failed = await overloaded.waitFor(m => m.type === 'receipt' && m.status === 'failed') as VoiceReceipt;
    assert.equal(failed.code, 'audio_overload');
    env.blockPush = false;
    env.releasePushes();
    overloaded.ws.close();
  } finally { await env.stop(); }
});

test('accepted voice receipt stays accepted on live query even if a subsequent DB write fails or a legacy submitting+accepted row exists', async () => {
  const env = await setup();
  try {
    const db = getConnection();
    // 1. Live gateway turn: after confirmLaunch atomically marks accepted, any subsequent DB write failure must not regress status to submitting/uncertain.
    const client = await env.connect();
    const { id, turnId } = await env.start(client);
    let confirmedRunId = '';
    env.onAfterConfirm = (runId) => {
      confirmedRunId = runId;
      // Simulate a transient SQLite failure immediately after confirmLaunch.
      db.exec(`CREATE TEMP TRIGGER block_post_accept_update BEFORE UPDATE ON voice_turn_receipts
        BEGIN SELECT RAISE(ABORT, 'transient post-accept write failure'); END;`);
    };
    client.ws.send(frame(0, 100));
    client.send({ type: 'finish', turnId, lastSeq: 0 });
    const receipt = await terminal(client, 'accepted');
    assert.equal(receipt.runId, confirmedRunId);
    assert.equal(receipt.code, 'accepted');
    db.exec('DROP TRIGGER block_post_accept_update');
    assert.equal((await env.status(id)).status, 'accepted');
    assert.equal(env.submitCount, 1);

    // 2. Legacy/pre-existing row with status='submitting', run_id set, code='accepted' is also recognized as accepted on live read.
    const legacyId = requestId();
    const legacyTurnId = randomUUID();
    db.prepare(`
      INSERT INTO voice_turn_receipts(user_id, client_request_id, turn_id, session_id, status, run_id, code, created_at)
      VALUES (?, ?, ?, 'session-A', 'submitting', 'run-legacy', 'accepted', ?)
    `).run(env.userId, legacyId, legacyTurnId, Date.now());
    assert.equal((await env.status(legacyId)).status, 'accepted');
  } finally { await env.stop(); }
});

test('same-tab rapid retry supersedes lingering active turn via replaceClientRequestId and supports pre-ready clientRequestId cancel while preserving concurrent-tab voice_busy', async () => {
  const env = await setup();
  try {
    // 1. Pre-ready cancel by clientRequestId cancels a turn while async validation is still pending.
    env.validationDelay = 150;
    const preReady = await env.connect();
    const preReadyId = requestId();
    preReady.send({ type: 'start', v: 1, sessionId: 'session-A', clientRequestId: preReadyId });
    for (let i = 0; i < 30 && !voiceTurnReceiptsDb.find(env.userId, preReadyId); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    preReady.send({ type: 'cancel', clientRequestId: preReadyId });
    const preCancelled = await terminal(preReady, 'cancelled');
    assert.equal(preCancelled.code, 'user_cancelled');
    env.validationDelay = 0;
    preReady.ws.close();

    // 2. Same-tab rapid retry: old socket is still OPEN on server (e.g. proxy close lag), new socket starts with replaceClientRequestId -> supersedes old turn instead of voice_busy.
    const first = await env.connect();
    const firstTurn = await env.start(first, 'session-A');

    // Another tab WITHOUT replaceClientRequestId is still blocked with voice_busy.
    const otherTab = await env.connect();
    otherTab.send({ type: 'start', v: 1, sessionId: 'session-B', clientRequestId: requestId() });
    assert.deepEqual(await otherTab.waitFor(m => m.type === 'error'), { type: 'error', code: 'voice_busy' });
    otherTab.ws.close();

    // Same tab retrying with matching replaceClientRequestId cleanly cancels firstTurn and opens the new turn.
    const retry = await env.connect();
    const retryId = requestId();
    retry.send({
      type: 'start',
      v: 1,
      sessionId: 'session-A',
      clientRequestId: retryId,
      replaceClientRequestId: firstTurn.id,
    });
    const retryReady = await retry.waitFor(m => m.type === 'ready');
    assert.equal(retryReady.type, 'ready');
    const supersededReceipt = await terminal(first, 'cancelled');
    assert.equal(supersededReceipt.code, 'superseded');
    assert.equal((await env.status(firstTurn.id)).status, 'cancelled');

    // 3. Once a turn enters finalizing/submitting, replaceClientRequestId must NEVER cancel or supersede it.
    env.finishDelay = 120;
    retry.ws.send(frame(0, 160));
    retry.send({ type: 'finish', turnId: (retryReady as { turnId: string }).turnId, lastSeq: 0 });
    await terminal(retry, 'finalizing');

    const duringFinalize = await env.connect();
    duringFinalize.send({
      type: 'start',
      v: 1,
      sessionId: 'session-A',
      clientRequestId: requestId(),
      replaceClientRequestId: retryId,
    });
    assert.deepEqual(await duringFinalize.waitFor(m => m.type === 'error'), { type: 'error', code: 'voice_busy' });
    await terminal(retry, 'accepted');
    assert.equal(env.submitCount, 1);
    duringFinalize.ws.close();
    retry.ws.close();
    first.ws.close();
  } finally { await env.stop(); }
});

test('pre-ready clientRequestId cancel and same-tab replaceClientRequestId supersede unsubmitted active turns without breaking multi-tab voice_busy', async () => {
  const env = await setup();
  try {
    // 1. Pre-ready cancel by clientRequestId cancels cleanly while validation is still running.
    env.validationDelay = 250;
    const preReady = await env.connect();
    const preReadyReqId = requestId();
    preReady.send({ type: 'start', v: 1, sessionId: 'session-A', clientRequestId: preReadyReqId });
    for (let i = 0; i < 30 && !voiceTurnReceiptsDb.find(env.userId, preReadyReqId); i++) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    preReady.send({ type: 'cancel', clientRequestId: preReadyReqId });
    const cancelledPreReady = await terminal(preReady, 'cancelled');
    assert.equal(cancelledPreReady.code, 'user_cancelled');
    env.validationDelay = 0;
    preReady.ws.close();

    // 2. Rapid retry on a new socket with matching replaceClientRequestId supersedes lingering active turn even before old socket closes.
    const first = await env.connect();
    const firstTurn = await env.start(first, 'session-A');

    // Another tab with an unrelated replaceClientRequestId is STILL blocked with voice_busy.
    const otherTab = await env.connect();
    otherTab.send({
      type: 'start',
      v: 1,
      sessionId: 'session-B',
      clientRequestId: requestId(),
      replaceClientRequestId: requestId(),
    });
    assert.deepEqual(await otherTab.waitFor(m => m.type === 'error'), { type: 'error', code: 'voice_busy' });
    otherTab.ws.close();

    // Same tab retrying immediately with replaceClientRequestId = firstTurn.id succeeds cleanly!
    const retrySameTab = await env.connect();
    const retryId = requestId();
    retrySameTab.send({
      type: 'start',
      v: 1,
      sessionId: 'session-A',
      clientRequestId: retryId,
      replaceClientRequestId: firstTurn.id,
    });
    const retryReady = await retrySameTab.waitFor(m => m.type === 'ready');
    assert.equal(retryReady.type, 'ready');
    assert.equal((await env.status(firstTurn.id)).status, 'cancelled');
    assert.equal((await env.status(firstTurn.id)).code, 'superseded');

    retrySameTab.send({ type: 'cancel', turnId: (retryReady as { turnId: string }).turnId });
    await terminal(retrySameTab, 'cancelled');
    first.ws.close();
    retrySameTab.ws.close();
  } finally {
    await env.stop();
  }
});
