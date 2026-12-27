import { randomBytes, randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import express from 'express';
import { WebSocket } from 'ws';

import { userDb, voiceTurnReceiptsDb } from '@/modules/database/index.js';
import type { AuthenticatedWebSocketRequest } from '@/shared/types.js';
import { getSecureSameOriginRequestOrigin } from '@/shared/utils.js';

import {
  VOICE_PROTOCOL, VOICE_VERSION, VOICE_HEADER_BYTES, VOICE_FRAME_SAMPLES,
  VOICE_SAMPLE_RATE, VOICE_MAX_AUDIO_SECONDS, VOICE_TICKET_TTL_MS,
  VOICE_MAX_TEXT_FRAME_BYTES, VOICE_MAX_DRAFT_CHARS,
} from '../../../shared/protocol/voice.js';
import type { VoiceReceipt, VoiceReceiptStatus, VoiceServerMessage, VoiceSubtitle } from '../../../shared/protocol/voice.js';

type LaunchResult = { accepted: boolean; runId?: string; reason?: string; uncertain?: boolean };
type ContextValidation<T> = { allowed: true; context: T } | { allowed: false; reason: string };
type GatewayDeps<T> = {
  isPlatform: boolean;
  native: {
    open(turnId: string, onSubtitle: (event: VoiceSubtitle) => void, onError: (code: string) => void): Promise<void>;
    push(turnId: string, pcm: Buffer): Promise<void>;
    finish(turnId: string): Promise<string>;
    cancel(turnId: string): void;
  };
  validate(input: { userId: number; sessionId: string; options: unknown }): ContextValidation<T> | Promise<ContextValidation<T>>;
  submit(input: { userId: number; sessionId: string; context: T; text: string; onLaunchAccepted: (runId: string) => void; onBeforeEngineLaunch: (info: { runId: string; appSessionId: string }) => boolean }): Promise<LaunchResult>;
};

type Ticket = { userId: number; origin: string; expiresAt: number; authExpiry: number };
type Turn<T> = {
  receipt: VoiceReceipt;
  userId: number;
  ws: WebSocket;
  superseded: () => void;
  context?: T;
  authExpiry: number;
  ready: boolean;
  nextSeq: number;
  samples: number;
  shortFrameSeen: boolean;
  pending: Set<Promise<void>>;
  idle?: ReturnType<typeof setTimeout>;
  maximum?: ReturnType<typeof setTimeout>;
};

const REQUEST_TTL_MS = 24 * 60 * 60 * 1000;
const IDLE_MS = 10_000;
const FINISH_MS = 5_000;
// Allows pre-recorded burst drain on ready (~12s at 40ms/frame) and mobile jitter without false overload.
const MAX_QUEUE = 300;
const MAX_SOCKET_BYTES = 64 * 1024;

function validRequestId(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{13}-[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i.test(value)) return false;
  const now = Date.now();
  const timestamp = Number(value.slice(0, 13));
  return timestamp >= now - REQUEST_TTL_MS && timestamp <= now + 60_000;
}

// Only protocol codes may reach browser receipts; never reflect native errors or transcripts.
function safeCode(value: unknown, fallback: string): string {
  return typeof value === 'string' && /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/.test(value) ? value : fallback;
}
function send(ws: WebSocket, message: VoiceServerMessage): void {
  if (ws.readyState !== WebSocket.OPEN) return;
  if (ws.bufferedAmount > MAX_SOCKET_BYTES) { ws.terminate(); return; }
  try { ws.send(JSON.stringify(message)); } catch { ws.terminate(); }
}

function timeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      value => { clearTimeout(timer); resolve(value); },
      error => { clearTimeout(timer); reject(error); },
    );
  });
}

/** Assembled by server/index: authenticated admission, stream framing and durable receipt ownership. */
export function createVoiceStreamGateway<T>(dependencies: GatewayDeps<T>) {
  const tickets = new Map<string, Ticket>();
  const upgraded = new WeakMap<IncomingMessage, Ticket>();
  const active = new Map<number, Turn<T>>();
  const connections = new Set<WebSocket>();
  let stopping = false;

  function authorized(userId: number, expires: number): boolean {
    return !stopping && Number.isSafeInteger(userId) && userId > 0 && Date.now() < expires && !!userDb.getUserById(userId);
  }

  function issueTicket(userId: number, origin: string, expiry: number) {
    if (!authorized(userId, expiry)) return { status: 403 } as const;
    const now = Date.now();
    for (const [key, ticket] of tickets) {
      if (ticket.expiresAt <= now || ticket.userId === userId) tickets.delete(key);
    }
    if (tickets.size >= 128) return { status: 429 } as const;
    const ticket = randomBytes(32).toString('base64url');
    tickets.set(ticket, {
      origin, userId, authExpiry: expiry, expiresAt: Math.min(expiry, now + VOICE_TICKET_TTL_MS),
    });
    return { status: 200, ticket } as const;
  }

  function findReceipt(userId: number, clientRequestId: string) {
    return voiceTurnReceiptsDb.find(userId, clientRequestId);
  }

  const router = express.Router();
  router.post('/ticket', (request, response) => {
    const auth = request as express.Request & { user?: { id: number }; authExpiresAt?: number };
    const userId = auth.user?.id;
    const origin = getSecureSameOriginRequestOrigin(request.headers);
    // Authentication middleware allows query tokens for SSE, but voice grants do not.
    const expiry = dependencies.isPlatform ? Number.MAX_SAFE_INTEGER : Number(auth.authExpiresAt) * 1000;
    if (!userId || !origin || (!dependencies.isPlatform && !request.headers.authorization)) {
      response.sendStatus(403);
      return;
    }
    const result = issueTicket(userId, origin, expiry);
    if (result.status === 403) { response.sendStatus(403); return; }
    if (result.status === 429) { response.status(429).json({ error: 'voice_busy' }); return; }
    response.json({ ticket: result.ticket });
  });

  router.get('/status', (request, response) => {
    const auth = request as express.Request & { user?: { id: number } };
    if (!auth.user?.id || (!dependencies.isPlatform && !request.headers.authorization)) {
      response.sendStatus(403);
      return;
    }
    if (!validRequestId(request.query.clientRequestId)) { response.sendStatus(400); return; }
    const receipt = findReceipt(auth.user.id, request.query.clientRequestId);
    if (!receipt) { response.sendStatus(404); return; }
    response.json(receipt);
  });

  function verify(request: AuthenticatedWebSocketRequest): boolean {
    if (stopping || connections.size >= 16 || request.url !== '/ws/voice') return false;
    const protocols = request.headers['sec-websocket-protocol'];
    if (typeof protocols !== 'string') return false;
    const parts = protocols.split(',').map(value => value.trim());
    if (parts.length !== 2 || parts[0] !== VOICE_PROTOCOL || !/^ticket\.[\w-]{43}$/.test(parts[1])) return false;
    const key = parts[1].slice(7);
    const ticket = tickets.get(key);
    if (!ticket || ticket.origin !== getSecureSameOriginRequestOrigin(request.headers) || ticket.expiresAt <= Date.now() ||
        !authorized(ticket.userId, ticket.authExpiry)) return false;
    tickets.delete(key);
    upgraded.set(request, ticket);
    return true;
  }

  function attach(ws: WebSocket, request: IncomingMessage): void {
    const ticket = upgraded.get(request);
    upgraded.delete(request);
    if (!ticket) { ws.close(1008); return; }
    connections.add(ws);
    let turn: Turn<T> | null = null;
    let started = false;
    let closed = false;
    let admissionTimer = setTimeout(() => ws.close(1008), IDLE_MS);
    function scheduleClose(): void {
      clearTimeout(admissionTimer);
      if (!closed) admissionTimer = setTimeout(() => ws.close(1000), 5000);
    }

    function clearTimers(current: Turn<T>): void {
      clearTimeout(current.idle);
      clearTimeout(current.maximum);
    }

    function move(current: Turn<T>, status: VoiceReceiptStatus, code?: string): boolean {
      const previous = current.receipt.status;
      if (!voiceTurnReceiptsDb.transition(ticket!.userId, current.receipt.turnId, previous, status, code)) {
        return false;
      }
      current.receipt = { ...current.receipt, status, ...(code ? { code } : {}) };
      return true;
    }

    function release(current: Turn<T>): void {
      clearTimers(current);
      if (active.get(current.userId) === current) active.delete(current.userId);
      dependencies.native.cancel(current.receipt.turnId);
    }

    function terminal(current: Turn<T>, status: VoiceReceiptStatus, code: string): void {
      try {
        if (move(current, status, code)) send(ws, current.receipt);
      } catch {
        send(ws, { type: 'error', code: 'receipt_storage_failed' });
      } finally {
        release(current);
        scheduleClose();
      }
    }

    function fail(current: Turn<T>, code: string, detail?: string): void {
      if (current.receipt.status === 'active' || current.receipt.status === 'finalizing') {
        console.warn('[voice-stream]', {
          turnId: current.receipt.turnId,
          status: current.receipt.status,
          code,
          ...(detail ? { detail } : {}),
          nextSeq: current.nextSeq,
          pending: current.pending.size,
        });
        terminal(current, 'failed', code);
      }
    }

    function resetIdle(current: Turn<T>): void {
      clearTimeout(current.idle);
      current.idle = setTimeout(() => fail(current, 'audio_idle'), IDLE_MS);
    }

    async function start(data: Record<string, unknown>): Promise<void> {
      const { clientRequestId, sessionId, options, replaceClientRequestId } = data;
      if (data.v !== VOICE_VERSION || !validRequestId(clientRequestId) ||
          typeof sessionId !== 'string' || !sessionId || sessionId.length > 200) {
        send(ws, { type: 'error', code: 'invalid_start' }); return;
      }
      const existing = findReceipt(ticket!.userId, clientRequestId);
      if (existing) {
        if (existing.sessionId !== sessionId) send(ws, { type: 'error', code: 'request_conflict' });
        else send(ws, existing);
        return;
      }
      const prior = active.get(ticket!.userId);
      if (
        prior &&
        prior.ws !== ws &&
        prior.receipt.status === 'active' &&
        (prior.ws.readyState !== WebSocket.OPEN ||
          (validRequestId(replaceClientRequestId) &&
            replaceClientRequestId === prior.receipt.clientRequestId))
      ) {
        prior.superseded();
      }
      if (started || active.has(ticket!.userId) || active.size >= 2 || !authorized(ticket!.userId, ticket!.authExpiry)) {
        send(ws, { type: 'error', code: 'voice_busy' }); return;
      }

      started = true;
      clearTimeout(admissionTimer);
      const receipt: VoiceReceipt = {
        type: 'receipt', clientRequestId, sessionId, turnId: randomUUID(), status: 'active',
      };
      voiceTurnReceiptsDb.prune(Date.now() - 2 * REQUEST_TTL_MS);
      if (!voiceTurnReceiptsDb.create(ticket!.userId, receipt, Date.now())) {
        send(ws, { type: 'error', code: 'voice_receipt_capacity' });
        scheduleClose();
        return;
      }
      // Reserve caller/host capacity before asynchronous persisted-history checks.
      // A disconnect during validation cancels the same receipt and cannot open
      // a stream afterward.
      const current: Turn<T> = turn = {
        receipt, userId: ticket!.userId, ws,
        superseded() {
          if (current.receipt.status === 'active') {
            terminal(current, 'cancelled', 'superseded');
          }
        },
        authExpiry: ticket!.authExpiry,
        ready: false, nextSeq: 0, samples: 0, shortFrameSeen: false, pending: new Set(),
      };
      active.set(ticket!.userId, current);
      resetIdle(current);
      current.maximum = setTimeout(() => fail(current, 'audio_timeout'), VOICE_MAX_AUDIO_SECONDS * 1000);
      let validation: ContextValidation<T>;
      try { validation = await dependencies.validate({ userId: ticket!.userId, sessionId, options }); }
      catch { validation = { allowed: false, reason: 'target_rejected' }; }
      if (closed || current.receipt.status !== 'active') return;
      if (!authorized(current.userId, current.authExpiry) || !validation.allowed) {
        terminal(current, 'rejected', validation.allowed ? 'authorization_expired' : safeCode(validation.reason, 'target_rejected'));
        return;
      }
      current.context = validation.context;
      try {
        await dependencies.native.open(receipt.turnId, subtitle => {
          if (current.receipt.status === 'active' || current.receipt.status === 'finalizing') {
            send(ws, { ...subtitle, turnId: receipt.turnId });
          }
        }, code => fail(current, safeCode(code, 'recognizer_failed')));
        if (closed || current.receipt.status !== 'active') {
          dependencies.native.cancel(receipt.turnId);
          return;
        }
        current.ready = true;
        resetIdle(current);
        send(ws, { type: 'ready', turnId: receipt.turnId, codec: 'pcm_s16le', rate: VOICE_SAMPLE_RATE, channels: 1, supportsDraft: true });
      } catch (openError) {
        fail(current, (openError as Error)?.message === 'busy' ? 'voice_busy' : 'recognizer_unavailable');
      }
    }

    function audio(bytes: Buffer): void {
      if (!turn || !turn.ready || turn.receipt.status !== 'active') {
        if (turn?.receipt.status === 'active') fail(turn, 'audio_before_ready');
        else if (!turn) ws.close(1008);
        return;
      }
      const current = turn;
      const bodyBytes = bytes.length - VOICE_HEADER_BYTES;
      if (!authorized(current.userId, current.authExpiry)) {
        fail(current, 'authorization_expired', 'auth-check');
        return;
      }
      if (current.pending.size >= MAX_QUEUE) {
        fail(current, 'audio_overload', 'queue-full');
        return;
      }
      if (bodyBytes <= 0 || bodyBytes % 2 !== 0 || bodyBytes > VOICE_FRAME_SAMPLES * 2) {
        fail(current, 'invalid_audio_frame', `bad-size:${bodyBytes}`);
        return;
      }
      if (current.shortFrameSeen) {
        fail(current, 'invalid_audio_frame', 'after-short-frame');
        return;
      }
      const version = bytes.readUInt32LE(0);
      if (version !== VOICE_VERSION) {
        fail(current, 'invalid_audio_frame', `bad-version:${version}`);
        return;
      }
      const seq = bytes.readUInt32LE(4);
      if (seq !== current.nextSeq) {
        fail(current, 'invalid_audio_frame', `bad-seq:${seq}!=${current.nextSeq}`);
        return;
      }
      if (current.samples + bodyBytes / 2 > VOICE_SAMPLE_RATE * VOICE_MAX_AUDIO_SECONDS) {
        fail(current, 'audio_timeout', 'max-samples');
        return;
      }
      current.nextSeq++;
      current.samples += bodyBytes / 2;
      current.shortFrameSeen = bodyBytes < VOICE_FRAME_SAMPLES * 2;
      resetIdle(current);
      const push = dependencies.native.push(current.receipt.turnId, bytes.subarray(VOICE_HEADER_BYTES));
      current.pending.add(push);
      void push.then(
        () => current.pending.delete(push),
        () => { current.pending.delete(push); fail(current, 'audio_overload'); },
      );
    }

    async function finish(current: Turn<T>, lastSeq: unknown, draft: unknown): Promise<void> {
      if (current.receipt.status !== 'active') { send(ws, current.receipt); return; }
      if (!current.ready || current.context === undefined || lastSeq !== current.nextSeq - 1 || current.nextSeq === 0) {
        fail(current, 'audio_incomplete'); return;
      }
      // An explicit draft is validated before the recognizer runs so a doomed turn fails
      // fast with both draft and transcript preserved in the composer. Silence still
      // rejects as empty_audio even when a draft is present.
      let draftText: string | undefined;
      if (draft !== undefined) {
        if (typeof draft !== 'string') { fail(current, 'draft_invalid'); return; }
        // The raw length is the bound: a whitespace-padded draft could otherwise slip
        // past a trimmed check while still carrying more characters than allowed.
        if (draft.length > VOICE_MAX_DRAFT_CHARS) { fail(current, 'draft_too_long'); return; }
        // Keep the raw draft: composition must preserve Markdown indentation and
        // trailing newlines; only all-whitespace drafts mean "transcript only".
        if (draft.trim()) draftText = draft;
      }
      const context = current.context;
      // First explicit end intent wins; disconnect is no longer a cancel.
      if (!move(current, 'finalizing')) { release(current); return; }
      clearTimers(current);
      send(ws, current.receipt);
      let text: string;
      try {
        text = await timeout((async () => {
          await Promise.all(current.pending);
          if (current.receipt.status !== 'finalizing') throw new Error('aborted');
          return dependencies.native.finish(current.receipt.turnId);
        })(), FINISH_MS);
      } catch { fail(current, 'recognizer_finish_failed'); return; }
      if ((current.receipt.status as VoiceReceiptStatus) !== 'finalizing') return;
      const transcript = text.trim();
      if (!transcript) { terminal(current, 'rejected', 'empty_audio'); return; }
      if (!authorized(current.userId, current.authExpiry)) { terminal(current, 'rejected', 'authorization_expired'); return; }
      if (!move(current, 'submitting')) { release(current); return; }
      send(ws, current.receipt);
      dependencies.native.cancel(current.receipt.turnId);
      // The composed content rides the existing `text` contract, so the plain-message
      // length, slash-prefix and destination revalidation on submission all apply to it.
      const content = draftText ? `${draftText}\n${transcript}` : transcript;
      let launchConfirmed = false;
      try {
        const result = await dependencies.submit({
          userId: current.userId, sessionId: current.receipt.sessionId, context, text: content,
          onLaunchAccepted(runId) {
            if (!voiceTurnReceiptsDb.confirmLaunch(current.userId, current.receipt.turnId, runId)) {
              throw new Error('Voice acceptance did not match a pending launch.');
            }
            launchConfirmed = true;
            current.receipt = { ...current.receipt, runId, status: 'accepted', code: 'accepted' };
          },
          onBeforeEngineLaunch(info) {
            if (info.appSessionId !== current.receipt.sessionId || !authorized(current.userId, current.authExpiry)) return false;
            const granted = voiceTurnReceiptsDb.claimLaunch(current.userId, current.receipt.turnId, info.runId);
            if (granted) current.receipt.runId = info.runId;
            return granted;
          },
        });
        if (launchConfirmed) {
          send(ws, current.receipt);
          release(current);
          scheduleClose();
        } else if (result.accepted && current.receipt.runId && result.runId === current.receipt.runId) {
          terminal(current, 'accepted', 'accepted');
        } else {
          const status = current.receipt.runId || result.uncertain ? 'uncertain' : 'rejected';
          terminal(current, status, safeCode(result.reason, status === 'uncertain' ? 'check_history' : 'target_rejected'));
        }
      } catch {
        if (launchConfirmed) {
          send(ws, current.receipt);
          release(current);
          scheduleClose();
        } else {
          terminal(current, current.receipt.runId ? 'uncertain' : 'rejected', 'check_history');
        }
      }
    }

    ws.on('message', (raw, isBinary) => {
      try {
        if (!Buffer.isBuffer(raw)) { ws.close(1003); return; }
        if (isBinary) { audio(raw); return; }
        if (raw.length > VOICE_MAX_TEXT_FRAME_BYTES) { ws.close(1009); return; }
        const data = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        if (!data || typeof data !== 'object' || Array.isArray(data)) { ws.close(1003); return; }
        if (data.type === 'start') {
          void start(data).catch(() => {
            if (turn) fail(turn, 'voice_failed');
            else send(ws, { type: 'error', code: 'voice_failed' });
          });
          return;
        }
        if (
          data.type === 'cancel' &&
          turn &&
          data.turnId === undefined &&
          data.clientRequestId === turn.receipt.clientRequestId
        ) {
          if (turn.receipt.status === 'active') terminal(turn, 'cancelled', 'user_cancelled');
          else send(ws, turn.receipt);
          return;
        }
        if (!turn || data.turnId !== turn.receipt.turnId) {
          send(ws, { type: 'error', code: 'unknown_turn' }); return;
        }
        if (data.type === 'finish') {
          void finish(turn, data.lastSeq, data.draft).catch(() => {
            if (turn?.receipt.status === 'submitting') terminal(turn, 'uncertain', 'check_history');
            else if (turn) fail(turn, 'voice_failed');
          });
        } else if (data.type === 'cancel') {
          if (turn.receipt.status === 'active') terminal(turn, 'cancelled', 'user_cancelled');
          else send(ws, turn.receipt);
        } else {
          fail(turn, 'invalid_message');
        }
      } catch {
        if (turn) fail(turn, 'invalid_message');
        else ws.close(1003);
      }
    });

    function disconnect(): void {
      if (closed) return;
      closed = true;
      clearTimeout(admissionTimer);
      connections.delete(ws);
      if (turn?.receipt.status === 'active') terminal(turn, 'cancelled', 'connection_lost');
    }
    ws.on('close', disconnect);
    ws.on('error', disconnect);
  }

  return {
    router, verify, attach,
    recover() {
      voiceTurnReceiptsDb.recover();
      voiceTurnReceiptsDb.prune(Date.now() - 2 * REQUEST_TTL_MS);
    },
    shutdown() {
      stopping = true;
      tickets.clear();
      for (const ws of connections) ws.terminate();
      for (const current of active.values()) dependencies.native.cancel(current.receipt.turnId);
    },
  };
}
