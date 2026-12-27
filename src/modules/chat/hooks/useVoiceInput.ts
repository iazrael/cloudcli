import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { AUTH_SESSION_EXPIRED_EVENT, AUTH_TOKEN_REFRESHED_EVENT, getAuthTokenAccountScope } from '@/shared/authToken';
import { AUTH_ACCOUNT_CHANGED_EVENT, VOICE_WAVE_HISTORY_SIZE } from '@/shared/constants';
import { recordVoiceDiagnostic } from '@/shared/diagnostics/voiceDiagnostics';
import { IS_PLATFORM } from '@/shared/utils';
import { getChatDraftSessionGeneration, subscribeToChatDrafts } from '@/shared/chatDrafts';
import { clearVoiceReceipts, forgetVoiceReceipt, readVoiceReceipt, rememberVoiceReceipt } from '@/shared/voiceReceipts';
import type { VoiceInputState, VoiceTurnTarget } from '@/shared/types';
import { VOICE_PROTOCOL, VOICE_VERSION, VOICE_FRAME_SAMPLES, VOICE_HEADER_BYTES, VOICE_SAMPLE_RATE, VOICE_MAX_AUDIO_SECONDS } from '@shared/protocol/voice';
import type { VoiceServerMessage } from '@shared/protocol/voice';

type Turn = {
  requestId: string;
  account: string;
  scope: string;
  target?: VoiceTurnTarget;
  abort: AbortController;
  socket?: WebSocket;
  context?: AudioContext;
  stream?: MediaStream;
  capture?: AudioWorkletNode;
  source?: MediaStreamAudioSourceNode;
  turnId?: string;
  startedAt: number;
  seq: number;
  preBuffer: Int16Array[];
  flushed?: boolean;
  flushedPendingReady?: boolean;
  intent: 'record' | 'flush' | 'finished';
  segments: Map<number, { revision: number; text: string; final: boolean }>;
  timer?: ReturnType<typeof setTimeout>;
  firstFrameTimer?: ReturnType<typeof setTimeout>;
  processStarted?: boolean;
  emptyInput?: boolean;
  checking?: boolean;
  confirmedUnknown?: boolean;
};

// Bounded local buffer for PCM frames captured between mic grant and server ready (~12s at 40ms/frame).
const MAX_PREBUFFER_FRAMES = 300;
// Must exceed full preBuffer drain (~300 * 1288B = 386KB) so ready burst never trips false overload.
const MAX_SOCKET_BUFFERED_BYTES = 512 * 1024;
const CONNECT_TIMEOUT_MS = 15_000;
const CAPTURE_STALL_MS = 2_000;
const FLUSH_TIMEOUT_MS = 2_000;
const RECEIPT_TIMEOUT_MS = 8_000;
const RECEIPT_POLL_DELAYS_MS = [250, 500, 750, 1000, 1000, 1000, 1000, 1000, 1000];
const CJK_OR_FULLWIDTH = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff01-\uff60]/;

function wait(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const onAbort = () => { clearTimeout(timer); resolve(); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function joinSegments(parts: string[]): string {
  let result = '';
  for (const raw of parts) {
    const segment = raw.trim();
    if (!segment) continue;
    if (!result) {
      result = segment;
      continue;
    }
    const prevChar = result.at(-1)!;
    const nextChar = segment[0];
    result += CJK_OR_FULLWIDTH.test(prevChar) || CJK_OR_FULLWIDTH.test(nextChar) ? segment : ` ${segment}`;
  }
  return result;
}

const subtitles = (turn: Turn) => joinSegments([...turn.segments].sort(([a], [b]) => a - b).map(([, segment]) => segment.text));

function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  if (/iPad|iPhone|iPod/i.test(navigator.userAgent || '')) return true;
  return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1;
}

function packFrame(seq: number, samples: Int16Array): ArrayBuffer {
  const binary = new ArrayBuffer(VOICE_HEADER_BYTES + samples.length * 2);
  const view = new DataView(binary);
  view.setUint32(0, VOICE_VERSION, true);
  view.setUint32(4, seq, true);
  for (let i = 0; i < samples.length; i++) {
    view.setInt16(VOICE_HEADER_BYTES + i * 2, samples[i], true);
  }
  return binary;
}

/** ChatComposer's independent voice turn: PCM goes only to the authenticated CloudCLI
 * socket and authoritative submission happens on the host, never via the text composer. */
export function useVoiceInput(
  scope: string | null,
  prepareTarget?: (signal: AbortSignal, bindTarget: (target: VoiceTurnTarget) => void) => Promise<VoiceTurnTarget>,
  onAccepted?: (sessionId: string, attachmentIds?: string[]) => void,
  account: string | null = null,
) {
  // Recording phase determines which gestures are available.
  const [state, setState] = useState<VoiceInputState>('idle');
  // Keep live subtitles separate from the user’s draft.
  const [text, setText] = useState('');
  // Preserve the last failure for the status banner after teardown.
  const [error, setError] = useState<string | null>(null);
  // The meter is an ephemeral visual sink, not transcript or React state.
  const meterRef = useRef<HTMLSpanElement>(null);
  const waveformRef = useRef<HTMLDivElement>(null);
  const meterClock = useRef(-Infinity);
  // A short display-only history of RMS values, reset when the recording ends.
  const waveLevels = useRef(new Float32Array(VOICE_WAVE_HISTORY_SIZE));
  // Reuse only a verified AudioContext that has already completed resume + addModule.
  const sharedContextRef = useRef<AudioContext | null>(null);
  const workletLoadedContextRef = useRef<AudioContext | null>(null);

  const resetMeter = useCallback(() => {
    meterRef.current?.style.setProperty('--voice-level', '0');
    waveformRef.current?.style.setProperty('--voice-level', '0');
    waveLevels.current.fill(0);
    for (let i = 0; i < waveLevels.current.length; i++) {
      waveformRef.current?.style.setProperty(`--wave-${i}`, '0');
    }
    meterClock.current = -Infinity;
  }, []);
  const updateMeter = useCallback((samples: Int16Array) => {
    const now = performance.now();
    if (now - meterClock.current < 100) return;
    meterClock.current = now;
    let squares = 0;
    for (let i = 0; i < samples.length; i++) squares += (samples[i] / 32768) ** 2;
    const rms = Math.sqrt(squares / samples.length);
    const level = Math.min(1, Math.max(0, (20 * Math.log10(Math.max(rms, 0.00001)) + 50) / 38));
    meterRef.current?.style.setProperty('--voice-level', level.toFixed(3));
    const wave = waveLevels.current;
    wave.copyWithin(0, 1);
    wave[wave.length - 1] = level;
    const surface = waveformRef.current;
    if (surface) {
      surface.style.setProperty('--voice-level', level.toFixed(3));
      for (let i = 0; i < wave.length; i++) surface.style.setProperty(`--wave-${i}`, wave[i].toFixed(3));
    }
  }, []);

  const turnRef = useRef<Turn | null>(null);
  const scopeRef = useRef(scope);
  const accountRef = useRef(account);
  const acceptedRef = useRef(onAccepted);
  useLayoutEffect(() => {
    scopeRef.current = scope;
    accountRef.current = account;
    acceptedRef.current = onAccepted;
  }, [scope,account,onAccepted]);

  const closeSharedContext = useCallback(() => {
    const ctx = sharedContextRef.current;
    sharedContextRef.current = null;
    workletLoadedContextRef.current = null;
    if (ctx && ctx.state !== 'closed') {
      ctx.onstatechange = null;
      void ctx.close().catch(() => console.warn('[voice] Audio context did not close'));
    }
  }, []);

  const stopAudio = useCallback((turn: Turn) => {
    resetMeter();
    clearTimeout(turn.firstFrameTimer);
    turn.firstFrameTimer = undefined;
    turn.stream?.getTracks().forEach((track) => {track.onended = null; track.onmute = null; track.stop();});
    turn.stream = undefined;
    if (turn.capture) {turn.capture.port.onmessage = null; turn.capture.disconnect(); turn.capture = undefined;}
    if (turn.source) {turn.source.disconnect(); turn.source = undefined;}
    if (turn.context) {
      const ctx = turn.context;
      ctx.onstatechange = null;
      turn.context = undefined;
      // Keep the shared AudioContext running on desktop (only tracks & graph nodes are stopped);
      // on iOS, sharedContextRef is not populated so every turn closes its context cleanly.
      if (ctx !== sharedContextRef.current && ctx.state !== 'closed') {
        if (workletLoadedContextRef.current === ctx) workletLoadedContextRef.current = null;
        void ctx.close().catch(() => console.warn('[voice] Audio context did not close'));
      }
    }
  }, [resetMeter]);
  const dispose = useCallback((turn: Turn, reason?: string, preserve = false) => {
    if (turnRef.current !== turn) return;
    turnRef.current = null;
    turn.abort.abort();
    clearTimeout(turn.timer);
    clearTimeout(turn.firstFrameTimer);
    turn.firstFrameTimer = undefined;
    turn.preBuffer.length = 0;
    stopAudio(turn);
    // Any failure with zero sent frames (empty, flush_timeout, audio_idle, capture_stalled, etc.) invalidates the cached context.
    if (!turn.seq && reason) closeSharedContext();
    if (turn.socket) {
      const sock = turn.socket;
      sock.onopen = null;
      sock.onmessage = null;
      sock.onerror = null;
      sock.onclose = null;
      turn.socket = undefined;
      if (sock.readyState < WebSocket.CLOSING) sock.close();
    }
    setState('idle');
    setError(reason ?? null);
    setText(preserve ? subtitles(turn) : '');
  }, [closeSharedContext, stopAudio]);
  const receiveReceipt = useCallback((turn: Turn, receipt: {status?: string; code?: string; sessionId?: string; clientRequestId?: string}) => {
    if (turnRef.current !== turn || accountRef.current !== turn.account || receipt.clientRequestId !== turn.requestId || receipt.sessionId !== turn.target?.sessionId) return false;
    recordVoiceDiagnostic('receipt', {
      elapsedMs: Math.round(performance.now() - turn.startedAt),
      code: receipt.code || receipt.status,
      seq: turn.seq,
    });
    if (receipt.status === 'accepted') {
      if (turn.target) forgetVoiceReceipt(turn.account,turn.target.sessionId,turn.requestId);
      const original = turn.target?.sessionId;
      const attachmentIds = turn.target?.attachmentIds;
      dispose(turn);
      if (original) {
        if (attachmentIds?.length) acceptedRef.current?.(original, attachmentIds);
        else acceptedRef.current?.(original);
      }
      return true;
    }
    if (receipt.status === 'uncertain') {
      turn.confirmedUnknown = true;
      stopAudio(turn);
      setState('uncertain');
      setError('uncertain');
      setText('');
      return true;
    }
    if (['failed', 'rejected', 'cancelled'].includes(receipt.status ?? '')) {
      if (turn.target) forgetVoiceReceipt(turn.account,turn.target.sessionId,turn.requestId);
      dispose(turn, receipt.status === 'cancelled' ? undefined : receipt.code || receipt.status, receipt.status !== 'cancelled');
      return true;
    }
    return false;
  }, [dispose, stopAudio]);
  const checkReceipt = useCallback(async (turn: Turn) => {
    if (turnRef.current !== turn || accountRef.current !== turn.account || turn.checking) return;
    turn.checking = true;
    clearTimeout(turn.timer);
    stopAudio(turn);
    setState('uncertain');
    setError(null);
    // Do not replay start/finish or offer partial as a draft while delivery is unknown.
    try {
      for (let attempt = 0; attempt < 10 && turnRef.current === turn && accountRef.current === turn.account && !turn.abort.signal.aborted; attempt++) {
        try {
          const response = await api.voice.asrStatus(turn.requestId);
          if (response.ok && receiveReceipt(turn, await response.json())) return;
        } catch {
          if (attempt === 9) console.warn('[voice] Receipt query retries exhausted');
        }
        const pause = RECEIPT_POLL_DELAYS_MS[attempt];
        if (pause !== undefined) await wait(pause, turn.abort.signal);
      }
    } finally {
      turn.checking = false;
      if (turnRef.current === turn) setError('uncertain');
    }
  }, [receiveReceipt, stopAudio]);
  const sendFinish = useCallback((turn: Turn) => {
    if (turnRef.current !== turn || turn.intent === 'finished') return;
    if (!turn.seq) {
      recordVoiceDiagnostic('finish_empty', { elapsedMs: Math.round(performance.now() - turn.startedAt) });
      dispose(turn, 'empty');
      return;
    }
    turn.intent = 'finished';
    if (turn.target) rememberVoiceReceipt(turn.account,turn.target.sessionId,turn.requestId);
    clearTimeout(turn.timer);
    recordVoiceDiagnostic('finish_sent', {
      elapsedMs: Math.round(performance.now() - turn.startedAt),
      seq: turn.seq,
      bufferedAmount: turn.socket?.bufferedAmount,
    });
    try {
      turn.socket?.send(JSON.stringify({type:'finish', turnId:turn.turnId,lastSeq:turn.seq - 1}));
    } catch { void checkReceipt(turn); return; }
    stopAudio(turn);
    // Do not fall into uncertain while buffered PCM bytes are still actively draining over a slow link.
    const waitForReceipt = (lastBuffered: number, stalledSince: number) => {
      clearTimeout(turn.timer);
      const sock = turn.socket;
      if (!sock || sock.readyState !== WebSocket.OPEN || sock.bufferedAmount === 0) {
        turn.timer = setTimeout(() => void checkReceipt(turn), RECEIPT_TIMEOUT_MS);
        return;
      }
      turn.timer = setTimeout(() => {
        if (turnRef.current !== turn || turn.intent !== 'finished') return;
        const remaining = sock.readyState === WebSocket.OPEN ? sock.bufferedAmount : 0;
        if (remaining === 0) {
          turn.timer = setTimeout(() => void checkReceipt(turn), RECEIPT_TIMEOUT_MS);
          return;
        }
        const now = performance.now();
        if (remaining < lastBuffered) {
          waitForReceipt(remaining, now);
        } else if (now - stalledSince >= RECEIPT_TIMEOUT_MS) {
          void checkReceipt(turn);
        } else {
          waitForReceipt(remaining, stalledSince);
        }
      }, 2000);
    };
    waitForReceipt(turn.socket?.bufferedAmount ?? 0, performance.now());
  }, [checkReceipt, dispose, stopAudio]);

  const completeFlush = useCallback((turn: Turn) => {
    if (turnRef.current !== turn || turn.flushed || turn.intent !== 'flush') return;
    turn.flushed = true;
    clearTimeout(turn.timer);
    stopAudio(turn);
    if (turn.turnId && turn.socket?.readyState === WebSocket.OPEN) {
      sendFinish(turn);
      return;
    }
    // User finished speaking before server ready arrived; keep waiting for ready to flush preBuffer.
    if (!turn.preBuffer.length) {
      dispose(turn, 'empty');
      return;
    }
    turn.flushedPendingReady = true;
    turn.timer = setTimeout(() => dispose(turn, 'connect_timeout', true), CONNECT_TIMEOUT_MS);
  }, [dispose, sendFinish, stopAudio]);

  const cancel = useCallback(() => {
    const turn = turnRef.current;
    if (!turn || turn.intent === 'finished') return;
    recordVoiceDiagnostic('cancel', {
      elapsedMs: Math.round(performance.now() - turn.startedAt),
      seq: turn.seq,
      preBuffer: turn.preBuffer.length,
    });
    if (turn.turnId && turn.socket?.readyState === WebSocket.OPEN) {
      try { turn.socket.send(JSON.stringify({type:'cancel', turnId:turn.turnId})); } catch { /* closing socket also cancels unsubmitted capture */ }
    }
    dispose(turn);
  }, [dispose]);

  const interrupt = useCallback(() => {
    const turn = turnRef.current;
    if (!turn || turn.intent === 'finished') return;
    recordVoiceDiagnostic('interrupt', {
      elapsedMs: Math.round(performance.now() - turn.startedAt),
      seq: turn.seq,
      preBuffer: turn.preBuffer.length,
    });
    if (turn.turnId && turn.socket?.readyState === WebSocket.OPEN) {
      try { turn.socket.send(JSON.stringify({type:'cancel', turnId:turn.turnId})); } catch { /* closing socket also cancels unsubmitted capture */ }
    }
    dispose(turn, 'interrupted', true);
  }, [dispose]);

  useEffect(() => {
    const turn = turnRef.current;
    // Session creation can redirect from a project draft to its own new session.
    // Any change of authenticated identity or unrelated scope invalidates capture.
    if (turn && (account !== turn.account || (scope !== turn.scope && scope !== turn.target?.sessionId))) {
      if (turn.intent === 'finished') dispose(turn);
      else cancel();
    }
    if (turnRef.current) return;
    setText(''); setError(null);
    const pending = readVoiceReceipt(account,scope);
    if (!account || !scope || !pending) return;
    const recovery: Turn = {
      requestId:pending.clientRequestId, account, scope, target:{sessionId:scope,options:{}},
      abort:new AbortController(),intent:'finished',startedAt:performance.now(),seq:0,preBuffer:[],segments:new Map(),
    };
    turnRef.current = recovery;
    void checkReceipt(recovery);
  }, [scope, account, cancel, dispose, checkReceipt]);
  useEffect(() => {
    // Close any cached running AudioContext before the page goes to background so iOS/WebKit
    // never suspends an active audio graph in the background.
    const invisible = () => {
      if (document.visibilityState !== 'visible') {
        interrupt();
        closeSharedContext();
      }
    };
    const pageHide = () => {
      interrupt();
      closeSharedContext();
    };
    const blur = () => { if (turnRef.current?.capture) interrupt(); };
    const generation = getChatDraftSessionGeneration();
    const unsubscribe = subscribeToChatDrafts(() => {
      if (generation !== getChatDraftSessionGeneration()) {
        clearVoiceReceipts();
        const turn = turnRef.current;
        if (turn) dispose(turn);
      }
    });
    const authChanged = (event: Event) => {
      if (event.type === 'storage' && (event as StorageEvent).key !== 'auth-token') return;
      if (event.type === AUTH_TOKEN_REFRESHED_EVENT || event.type === 'storage') {
        if (IS_PLATFORM || accountRef.current === getAuthTokenAccountScope()) return;
      }
      const turn = turnRef.current;
      if (turn) dispose(turn);
    };
    const authEvents = [AUTH_ACCOUNT_CHANGED_EVENT,AUTH_SESSION_EXPIRED_EVENT,AUTH_TOKEN_REFRESHED_EVENT,'storage'];
    authEvents.forEach(event=>window.addEventListener(event,authChanged));
    document.addEventListener('visibilitychange', invisible);
    window.addEventListener('blur', blur);
    window.addEventListener('pagehide', pageHide);
    return () => {
      unsubscribe();
      authEvents.forEach(event=>window.removeEventListener(event,authChanged));
      document.removeEventListener('visibilitychange', invisible);
      window.removeEventListener('blur', blur);
      window.removeEventListener('pagehide', pageHide);
      const turn = turnRef.current;
      if (turn) dispose(turn);
      closeSharedContext();
    };
  }, [interrupt, closeSharedContext, dispose]);

  const start = useCallback(async () => {
    const current = turnRef.current;
    if (
      current &&
      current.intent === 'finished' &&
      !current.checking &&
      !current.confirmedUnknown &&
      current.target &&
      !readVoiceReceipt(current.account, current.target.sessionId)
    ) {
      dispose(current);
    }
    if (turnRef.current || !scopeRef.current || !accountRef.current || !prepareTarget) return;
    const pending = readVoiceReceipt(accountRef.current, scopeRef.current);
    if (pending) {
      const recovery: Turn = {
        requestId: pending.clientRequestId, account: accountRef.current, scope: scopeRef.current,
        target: { sessionId: scopeRef.current, options: {} },
        abort: new AbortController(), intent: 'finished', startedAt: performance.now(), seq: 0, preBuffer: [], segments: new Map(),
      };
      turnRef.current = recovery;
      void checkReceipt(recovery);
      return;
    }
    setError(null);
    setText('');
    if (!globalThis.isSecureContext || !crypto.randomUUID || !navigator.mediaDevices?.getUserMedia || typeof AudioContext === 'undefined') {
      setError('microphone-unavailable');
      return;
    }
    setState('connecting');
    const turn: Turn = {
      requestId: `${Date.now()}-${crypto.randomUUID()}`,
      scope: scopeRef.current,
      account: accountRef.current,
      abort: new AbortController(), intent: 'record', startedAt: performance.now(), seq: 0, preBuffer: [], segments: new Map(),
    };
    turnRef.current = turn;
    const live = () => turnRef.current === turn && accountRef.current === turn.account && !turn.abort.signal.aborted;
    const fail = (code: string) => {
      if (!live()) return;
      recordVoiceDiagnostic('fail', {
        elapsedMs: Math.round(performance.now() - turn.startedAt),
        code,
        seq: turn.seq,
        preBuffer: turn.preBuffer.length,
        bufferedAmount: turn.socket?.bufferedAmount,
        contextState: turn.context?.state,
      });
      // Drop any cached AudioContext if setup itself failed or timed out so the next turn starts clean.
      if (!turn.capture && turn.context && turn.context === sharedContextRef.current) {
        closeSharedContext();
      }
      if (turn.intent === 'finished') void checkReceipt(turn);
      else dispose(turn, code, true);
    };
    const sendSamples = (samples: Int16Array): boolean => {
      const socket = turn.socket;
      if (!socket || socket.readyState !== WebSocket.OPEN) return false;
      if (!samples.length || samples.length > VOICE_FRAME_SAMPLES) {
        fail('frame_size_invalid');
        return false;
      }
      if (socket.bufferedAmount > MAX_SOCKET_BUFFERED_BYTES) {
        fail('socket_overload');
        return false;
      }
      try {
        socket.send(packFrame(turn.seq++, samples));
        return true;
      } catch {
        fail('connection');
        return false;
      }
    };
    try {
      turn.timer = setTimeout(() => fail('connect_timeout'), CONNECT_TIMEOUT_MS);
      // Request microphone permission first (on iOS PWA, getUserMedia switches the audio
      // session to PlayAndRecord; creating AudioContext / addModule before permission can wedge).
      const reusedContext = Boolean(sharedContextRef.current && sharedContextRef.current.state !== 'closed');
      recordVoiceDiagnostic('start', { reusedContext, contextState: sharedContextRef.current?.state });
      const stream = await navigator.mediaDevices.getUserMedia({audio:{channelCount:1, echoCancellation:true, noiseSuppression:true}});
      if (!live()) { stream.getTracks().forEach(track => track.stop()); return; }
      turn.stream = stream;
      recordVoiceDiagnostic('gum_done', { elapsedMs: Math.round(performance.now() - turn.startedAt) });

      let context = sharedContextRef.current && sharedContextRef.current.state !== 'closed'
        ? sharedContextRef.current
        : new AudioContext();
      turn.context = context;
      if (context.state !== 'running') {
        await context.resume();
        if (!live()) return;
        recordVoiceDiagnostic('resume_done', { elapsedMs: Math.round(performance.now() - turn.startedAt), contextState: context.state });
      }
      // iOS Safari can occasionally fail to resume a previously suspended/interrupted AudioContext; recreate cleanly.
      if (context.state !== 'running') {
        recordVoiceDiagnostic('context_recreate', {
          elapsedMs: Math.round(performance.now() - turn.startedAt),
          contextState: context.state,
        });
        closeSharedContext();
        context = new AudioContext();
        turn.context = context;
        await context.resume();
        if (!live()) return;
      }
      if (workletLoadedContextRef.current !== context) {
        await context.audioWorklet.addModule('/asr-pcm-worklet.js');
        if (!live()) return;
        workletLoadedContextRef.current = context;
        recordVoiceDiagnostic('worklet_done', { elapsedMs: Math.round(performance.now() - turn.startedAt) });
      }
      // Only promote to the shared cache on non-iOS once mic + running context + worklet all succeeded cleanly.
      // On iOS PWA, leaving a running AudioContext alive across turns/background can wedge the page audio session.
      if (!isIosDevice()) {
        sharedContextRef.current = context;
        workletLoadedContextRef.current = context;
      }
      recordVoiceDiagnostic('mic_ready', {
        elapsedMs: Math.round(performance.now() - turn.startedAt),
        contextState: context.state,
        sampleRate: context.sampleRate,
      });
      stream.getTracks().forEach(track => {
        track.onended = () => fail('microphone');
        // Transient mute/unmute fires on iOS audio route switches; log without killing the turn.
        track.onmute = () => recordVoiceDiagnostic('track_muted', { elapsedMs: Math.round(performance.now() - turn.startedAt) });
      });

      // Start local capture immediately on mic grant so users can speak without waiting for WS ready.
      const capture = turn.capture = new AudioWorkletNode(context, 'asr-pcm', {numberOfInputs:1, numberOfOutputs:1, channelCount:1});
      const source = turn.source = context.createMediaStreamSource(stream);
      capture.port.onmessage = ({data: frame}) => {
        if (!live()) return;
        if (frame.type === 'process_started') {
          turn.processStarted = true;
          turn.emptyInput = Boolean(frame.emptyInput);
          return;
        }
        if (frame.type === 'pcm') {
          if (turn.firstFrameTimer) {
            clearTimeout(turn.firstFrameTimer);
            turn.firstFrameTimer = undefined;
          }
          if (turn.intent === 'finished') return;
          const samples = frame.samples as Int16Array;
          if (!samples.length || samples.length > VOICE_FRAME_SAMPLES) { fail('frame_size_invalid'); return; }
          if (turn.intent === 'record') updateMeter(samples);
          if (turn.turnId && turn.socket?.readyState === WebSocket.OPEN) {
            sendSamples(samples);
          } else {
            if (turn.preBuffer.length >= MAX_PREBUFFER_FRAMES) { fail('prebuffer_overload'); return; }
            turn.preBuffer.push(samples);
          }
        } else if (frame.type === 'flushed' && turn.intent === 'flush') {
          recordVoiceDiagnostic('flush_done', {
            elapsedMs: Math.round(performance.now() - turn.startedAt),
            seq: turn.seq,
            preBuffer: turn.preBuffer.length,
            ...(typeof frame.processCalls === 'number' ? { processCalls: frame.processCalls } : {}),
            ...(typeof frame.emptyInputCalls === 'number' ? { emptyInputCalls: frame.emptyInputCalls } : {}),
          });
          completeFlush(turn);
        }
      };
      capture.onprocessorerror = () => { closeSharedContext(); fail('microphone'); };
      context.onstatechange = () => {
        if (live() && turn.intent === 'record' && context.state !== 'running') fail('microphone');
      };
      source.connect(capture);
      capture.connect(context.destination); // worklet output is silent, and must be pulled.
      // Fail fast when the audio render thread or mic input stalls with zero PCM frames
      // instead of letting the user speak into a silent box until server audio_idle (10s).
      turn.firstFrameTimer = setTimeout(() => {
        if (!live() || turn.intent !== 'record' || turn.seq > 0 || turn.preBuffer.length > 0) return;
        recordVoiceDiagnostic('capture_stalled', {
          elapsedMs: Math.round(performance.now() - turn.startedAt),
          contextState: turn.context?.state,
          processStarted: Boolean(turn.processStarted),
          ...(turn.processStarted ? { emptyInput: Boolean(turn.emptyInput) } : {}),
        });
        if (turn.turnId && turn.socket?.readyState === WebSocket.OPEN) {
          try { turn.socket.send(JSON.stringify({ type: 'cancel', turnId: turn.turnId })); } catch { /* closing socket also cancels */ }
        }
        dispose(turn, 'capture_stalled');
      }, CAPTURE_STALL_MS);
      setState('recording');

      // Prepare target session and request single-use voice ticket in parallel while recording locally.
      const [target, ticketResponse] = await Promise.all([
        prepareTarget(turn.abort.signal, (bound) => { turn.target = bound; }),
        api.voice.asrTicket(turn.abort.signal),
      ]);
      if (!live()) return;
      turn.target = target;
      if (!ticketResponse.ok) throw new Error(ticketResponse.status === 404 ? 'refresh' : 'ticket');
      const {ticket} = await ticketResponse.json();
      if (!live()) return;
      if (typeof ticket !== 'string' || !ticket) throw new Error('ticket');
      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = turn.socket = new WebSocket(`${protocol}//${location.host}/ws/voice`, [VOICE_PROTOCOL, `ticket.${ticket}`]);
      socket.onopen = () => {
        if (!live()) return;
        try {socket.send(JSON.stringify({type:'start', v:VOICE_VERSION, clientRequestId:turn.requestId, sessionId:target.sessionId, options:target.options}));} catch {fail('connection');}
      };
      socket.onerror = () => fail('connection');
      socket.onclose = () => fail('connection');
      socket.onmessage = async ({data}) => {
        if (!live() || typeof data !== 'string') return;
        try {
          const message = JSON.parse(data) as VoiceServerMessage;
          if (message.type === 'receipt') {
            receiveReceipt(turn, message);
            return;
          }
          if (message.type === 'error') { fail(message.code || 'failed'); return; }
          if (message.type === 'ready') {
            if (turn.turnId || message.codec !== 'pcm_s16le' || message.rate !== VOICE_SAMPLE_RATE || message.channels !== 1) {
              fail('refresh'); return;
            }
            // Keep the 2s flush fallback timer intact if finish() already armed it before ready arrived.
            if (turn.intent === 'record') clearTimeout(turn.timer);
            turn.turnId = message.turnId;
            const buffered = turn.preBuffer.splice(0, turn.preBuffer.length);
            recordVoiceDiagnostic('ws_ready', {
              elapsedMs: Math.round(performance.now() - turn.startedAt),
              preBuffer: buffered.length,
              bufferedAmount: socket.bufferedAmount,
            });
            // Drain locally captured pre-buffer frames in order before live frames continue.
            for (const samples of buffered) {
              if (!sendSamples(samples)) return;
            }
            if (buffered.length) {
              recordVoiceDiagnostic('drain_done', {
                elapsedMs: Math.round(performance.now() - turn.startedAt),
                seq: turn.seq,
                bufferedAmount: socket.bufferedAmount,
              });
            }
            if (turn.flushedPendingReady) {
              turn.flushedPendingReady = false;
              sendFinish(turn);
              return;
            }
            if (turn.intent === 'record') {
              turn.timer = setTimeout(() => fail('audio_timeout'), VOICE_MAX_AUDIO_SECONDS * 1000);
            }
          } else if (message.turnId === turn.turnId && (message.type === 'partial' || message.type === 'segmentFinal')) {
            const old = turn.segments.get(message.segment);
            if (!old?.final && (!old || message.revision >= old.revision)) {
              turn.segments.set(message.segment,{revision:message.revision,text:String(message.text || ''),final:message.type === 'segmentFinal'});
              setText(subtitles(turn));
            }
          }
        } catch (e) {
          fail((e as Error)?.name === 'NotAllowedError' ? 'denied' : 'microphone');
        }
      };
    } catch(e) {
      if (live()) fail((e as Error)?.name === 'NotAllowedError' ? 'denied' : (e as Error)?.message || 'failed');
    }
  }, [prepareTarget, checkReceipt, closeSharedContext, completeFlush, dispose, receiveReceipt, sendFinish, updateMeter]);

  const finish = useCallback(() => {
    const turn = turnRef.current;
    if (!turn || turn.intent !== 'record') return;
    // Release while permission/worklet setup is pending: never submit unseen audio, and report clearly.
    if (!turn.capture) {
      recordVoiceDiagnostic('finish_not_ready', {
        elapsedMs: Math.round(performance.now() - turn.startedAt),
      });
      if (turn.turnId && turn.socket?.readyState === WebSocket.OPEN) {
        try { turn.socket.send(JSON.stringify({type:'cancel', turnId:turn.turnId})); } catch { /* closing socket also cancels unsubmitted capture */ }
      }
      dispose(turn, 'mic_not_ready');
      return;
    }
    resetMeter();
    clearTimeout(turn.firstFrameTimer);
    turn.firstFrameTimer = undefined;
    turn.intent = 'flush';
    setState('finalizing');
    clearTimeout(turn.timer);
    turn.timer = setTimeout(() => {
      if (turnRef.current !== turn || turn.flushed) return;
      recordVoiceDiagnostic('flush_fallback', {
        elapsedMs: Math.round(performance.now() - turn.startedAt),
        seq: turn.seq,
        preBuffer: turn.preBuffer.length,
      });
      // If audio frames were already captured, finalize with what we have instead of discarding speech.
      if (turn.seq > 0 || turn.preBuffer.length > 0) {
        completeFlush(turn);
      } else {
        dispose(turn, 'flush_timeout', true);
      }
    }, FLUSH_TIMEOUT_MS);
    turn.capture.port.postMessage('flush');
  }, [completeFlush, dispose, resetMeter]);

  const toggle = useCallback(() => {
    if (state === 'idle') void start();
    else if (state === 'connecting' || state === 'recording') finish();
    else if (state === 'uncertain' && turnRef.current) void checkReceipt(turnRef.current);
  }, [state, start, finish, checkReceipt]);

  const dismiss = () => {
    const turn = turnRef.current;
    if (state === 'uncertain' && turn?.target && turn.intent === 'finished') {
      if (turn.checking) return;
      // Only forget a server-confirmed unknown receipt; unconfirmed receipts stay in storage until resolved or expired.
      if (turn.confirmedUnknown) forgetVoiceReceipt(turn.account, turn.target.sessionId, turn.requestId);
      dispose(turn);
      return;
    }
    setText('');
    setError(null);
  };
  return {state, text, error, meterRef, waveformRef, start, finish, cancel, toggle, dismiss};
}
