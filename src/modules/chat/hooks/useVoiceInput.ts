import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { voicePlayer } from '@/modules/chat/utils/voicePlayer';
import { api } from '@/shared/api';
import { AUTH_SESSION_EXPIRED_EVENT, AUTH_TOKEN_REFRESHED_EVENT, getAuthTokenAccountScope } from '@/shared/authToken';
import { AUTH_ACCOUNT_CHANGED_EVENT, VOICE_WAVE_HISTORY_SIZE } from '@/shared/constants';
import { recordVoiceDiagnostic } from '@/shared/diagnostics/voiceDiagnostics';
import { closeNotificationAudioContext, IS_PLATFORM, setVoiceCaptureActive } from '@/shared/utils';
import { getChatDraftSessionGeneration, subscribeToChatDrafts } from '@/shared/chatDrafts';
import { clearVoiceReceipts, forgetVoiceReceipt, readVoiceReceipt, rememberVoiceReceipt } from '@/shared/voiceReceipts';
import type { VoiceInputState, VoiceStartTrigger, VoiceTurnTarget } from '@/shared/types';
import { VOICE_PROTOCOL, VOICE_VERSION, VOICE_FRAME_SAMPLES, VOICE_HEADER_BYTES, VOICE_SAMPLE_RATE, VOICE_MAX_AUDIO_SECONDS, VOICE_MAX_DRAFT_CHARS } from '@shared/protocol/voice';
import type { VoiceServerMessage } from '@shared/protocol/voice';

type Turn = {
  requestId: string;
  replaceRequestId?: string;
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
  captureReady?: boolean;
  hasNonZeroAudio?: boolean;
  silentFrames: number;
  captureRebuilt?: boolean;
  flushed?: boolean;
  flushedPendingReady?: boolean;
  intent: 'record' | 'flush' | 'finished';
  segments: Map<number, { revision: number; text: string; final: boolean }>;
  timer?: ReturnType<typeof setTimeout>;
  firstFrameTimer?: ReturnType<typeof setTimeout>;
  captureRebuildTimer?: ReturnType<typeof setTimeout>;
  stateRecoveryTimer?: ReturnType<typeof setTimeout>;
  processStarted?: boolean;
  emptyInput?: boolean;
  checking?: boolean;
  confirmedUnknown?: boolean;
  /** Pre-voice draft frozen when the user releases the button; sent in the finish frame
   * only when the host advertised `supportsDraft`, so late flush/ready waits cannot pick
   * up a draft edited after release. */
  draftText?: string;
  supportsDraft?: boolean;
};

// Bounded local buffer for PCM frames captured between mic grant and server ready (~12s at 40ms/frame).
const MAX_PREBUFFER_FRAMES = 300;
// Must exceed full preBuffer drain (~300 * 1288B = 386KB) so ready burst never trips false overload.
const MAX_SOCKET_BUFFERED_BYTES = 512 * 1024;
const CONNECT_TIMEOUT_MS = 15_000;
const AUDIO_RESUME_TIMEOUT_MS = 1_500;
const WORKLET_LOAD_TIMEOUT_MS = 4_000;
const CAPTURE_REBUILD_MS = 800;
const CAPTURE_STALL_MS = 2_000;
const STATE_RECOVERY_GRACE_MS = 1_000;
const SILENT_REBUILD_FRAMES = 30;
const SILENT_STALL_FRAMES = 80;
const FLUSH_TIMEOUT_MS = 2_000;
const RECEIPT_TIMEOUT_MS = 8_000;
const RECEIPT_POLL_DELAYS_MS = [250, 500, 750, 1000, 1000, 1000, 1000, 1000, 1000];
const CJK_OR_FULLWIDTH = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff01-\uff60]/;

const KNOWN_VOICE_ERROR_CODES = new Set([
  'mic_not_ready',
  'interrupted',
  'denied',
  'microphone_unavailable',
  'microphone_not_found',
  'microphone',
  'audio_context_failed',
  'capture_stalled',
  'empty',
  'empty_audio',
  'connect_timeout',
  'connection',
  'audio_timeout',
  'audio_idle',
  'flush_timeout',
  'prebuffer_overload',
  'socket_overload',
  'audio_overload',
  'frame_size_invalid',
  'attachments_not_ready',
  'session',
  'ticket',
  'authorization_expired',
  'refresh',
  'voice_busy',
  'recognizer_unavailable',
  'recognizer_failed',
  'recognizer_finish_failed',
  'not_ready',
  'uncertain',
  'failed',
]);

function getAudioContextConstructor(): typeof AudioContext | undefined {
  if (typeof globalThis === 'undefined') return undefined;
  const scope = globalThis as typeof globalThis & { webkitAudioContext?: typeof AudioContext };
  return scope.AudioContext ?? scope.webkitAudioContext;
}

function withStageTimeout<T>(promise: Promise<T>, ms: number, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new Error('cancelled'));
  return new Promise<T>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', onAbort);
    };
    const onAbort = () => {
      cleanup();
      reject(new Error('cancelled'));
    };
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error('audio_context_failed'));
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => { cleanup(); resolve(value); },
      (err) => { cleanup(); reject(err); },
    );
  });
}

function classifyVoiceError(error: unknown, phase: 'gum' | 'audio' | 'target' | 'ws'): string {
  const name = (error as { name?: string })?.name || '';
  const message = (error as { message?: string })?.message || '';
  if (KNOWN_VOICE_ERROR_CODES.has(message)) return message;
  if (phase === 'gum') {
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') {
      return 'denied';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError' || name === 'OverconstrainedError') {
      return 'microphone_not_found';
    }
    return 'microphone';
  }
  if (phase === 'audio') return 'audio_context_failed';
  return 'connection';
}

function hasNonZeroSample(samples: Int16Array): boolean {
  for (let i = 0; i < samples.length; i++) {
    if (samples[i] !== 0) return true;
  }
  return false;
}

function sendSocketCancel(turn: Turn): void {
  if (turn.socket?.readyState !== WebSocket.OPEN) return;
  try {
    if (turn.turnId) {
      turn.socket.send(JSON.stringify({ type: 'cancel', turnId: turn.turnId }));
    } else {
      turn.socket.send(JSON.stringify({ type: 'cancel', clientRequestId: turn.requestId }));
    }
  } catch {
    /* closing socket also cancels unsubmitted capture */
  }
}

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

function splitSubtitles(turn: Turn): { finalText: string; partialText: string } {
  const ordered = [...turn.segments]
    .sort(([a], [b]) => a - b)
    .map(([, segment]) => segment)
    .filter((segment) => segment.text.trim().length > 0);
  const full = joinSegments(ordered.map((segment) => segment.text));
  const leadingFinals: string[] = [];
  for (const segment of ordered) {
    if (!segment.final) break;
    leadingFinals.push(segment.text);
  }
  const finalPrefix = joinSegments(leadingFinals);
  return {
    finalText: finalPrefix,
    partialText: full.slice(finalPrefix.length),
  };
}

function isIosDevice(): boolean {
  if (typeof navigator === 'undefined') return false;
  if (/iPad|iPhone|iPod/i.test(navigator.userAgent || '')) return true;
  return navigator.platform === 'MacIntel' && (navigator.maxTouchPoints ?? 0) > 1;
}

function readUserActivation(): 'active' | 'been_active' | 'inactive' | 'unsupported' {
  if (typeof navigator === 'undefined') return 'unsupported';
  const activation = (navigator as Navigator & {
    userActivation?: { isActive?: boolean; hasBeenActive?: boolean };
  }).userActivation;
  if (!activation || typeof activation.isActive !== 'boolean') return 'unsupported';
  if (activation.isActive) return 'active';
  return activation.hasBeenActive ? 'been_active' : 'inactive';
}

function readPageContext(): {
  visibilityState?: string;
  hasFocus?: boolean;
  userActivation: 'active' | 'been_active' | 'inactive' | 'unsupported';
} {
  const visibilityState = typeof document !== 'undefined' ? document.visibilityState : undefined;
  const hasFocus = typeof document !== 'undefined' && typeof document.hasFocus === 'function'
    ? document.hasFocus()
    : undefined;
  return {
    ...(visibilityState ? { visibilityState } : {}),
    ...(typeof hasFocus === 'boolean' ? { hasFocus } : {}),
    userActivation: readUserActivation(),
  };
}

function sanitizeDiagnosticError(error: unknown): { errorName?: string; errorMessage?: string } {
  const rawName = typeof (error as { name?: unknown })?.name === 'string'
    ? (error as { name: string }).name.trim()
    : '';
  const rawMessage = typeof (error as { message?: unknown })?.message === 'string'
    ? (error as { message: string }).message.replace(/\s+/g, ' ').trim()
    : '';
  const errorName = rawName ? rawName.slice(0, 64) : undefined;
  const cleanedMessage = rawMessage
    .replace(/\b(?:https?|wss?):\/\/\S+/gi, '<url>')
    .slice(0, 160);
  return {
    ...(errorName ? { errorName } : {}),
    ...(cleanedMessage ? { errorMessage: cleanedMessage } : {}),
  };
}

function probeGumFailureContext(startedAt: number, trigger?: VoiceStartTrigger): void {
  const queryPermission = async (): Promise<string> => {
    if (typeof navigator === 'undefined') return 'unsupported';
    const permissions = (navigator as Navigator & {
      permissions?: { query?: (descriptor: { name: PermissionName }) => Promise<{ state?: string }> };
    }).permissions;
    if (!permissions?.query) return 'unsupported';
    try {
      const status = await permissions.query({ name: 'microphone' as PermissionName });
      return typeof status?.state === 'string' ? status.state : 'unknown';
    } catch {
      return 'query_failed';
    }
  };
  const countAudioInputs = async (): Promise<number | undefined> => {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices?.enumerateDevices) return undefined;
    try {
      const devices = await navigator.mediaDevices.enumerateDevices();
      return devices.filter((device) => device.kind === 'audioinput').length;
    } catch {
      return undefined;
    }
  };
  void Promise.all([queryPermission(), countAudioInputs()]).then(([permissionState, audioInputCount]) => {
    recordVoiceDiagnostic('gum_fail_probe', {
      elapsedMs: Math.round(performance.now() - startedAt),
      ...(trigger ? { trigger } : {}),
      permissionState,
      ...(typeof audioInputCount === 'number' ? { audioInputCount } : {}),
      ...readPageContext(),
    });
  });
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
  getDraftText?: () => string,
) {
  // Recording phase determines which gestures are available.
  const [state, setState] = useState<VoiceInputState>('idle');
  // Keep the settled prefix and live suffix together so the composer can style them separately.
  const [{ finalText, partialText }, setSubtitles] = useState({ finalText: '', partialText: '' });
  const text = finalText + partialText;
  // Preserve the last failure for the status banner after teardown.
  const [error, setError] = useState<string | null>(null);
  // The meter is an ephemeral visual sink, not transcript or React state.
  const meterRef = useRef<HTMLSpanElement>(null);
  const waveformRef = useRef<HTMLDivElement>(null);
  const cursorRef = useRef<HTMLSpanElement>(null);
  const meterClock = useRef(-Infinity);
  // A short display-only history of RMS values, reset when the recording ends.
  const waveLevels = useRef(new Float32Array(VOICE_WAVE_HISTORY_SIZE));
  // Reuse only a verified AudioContext that has already completed resume + addModule.
  const sharedContextRef = useRef<AudioContext | null>(null);
  const workletLoadedContextRef = useRef<AudioContext | null>(null);

  const syncTranscript = useCallback((sourceTurn?: Turn | null) => {
    setSubtitles(sourceTurn ? splitSubtitles(sourceTurn) : { finalText: '', partialText: '' });
  }, []);

  const resetMeter = useCallback(() => {
    meterRef.current?.style.setProperty('--voice-level', '0');
    waveformRef.current?.style.setProperty('--voice-level', '0');
    cursorRef.current?.style.setProperty('--voice-level', '0');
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
    const formatted = level.toFixed(3);
    meterRef.current?.style.setProperty('--voice-level', formatted);
    cursorRef.current?.style.setProperty('--voice-level', formatted);
    const wave = waveLevels.current;
    wave.copyWithin(0, 1);
    wave[wave.length - 1] = level;
    const surface = waveformRef.current;
    if (surface) {
      surface.style.setProperty('--voice-level', formatted);
      for (let i = 0; i < wave.length; i++) surface.style.setProperty(`--wave-${i}`, wave[i].toFixed(3));
    }
  }, []);

  const turnRef = useRef<Turn | null>(null);
  const lastAbortedRequestRef = useRef<{ account: string; requestId: string } | null>(null);
  const scopeRef = useRef(scope);
  const accountRef = useRef(account);
  const acceptedRef = useRef(onAccepted);
  const getDraftTextRef = useRef(getDraftText);
  // Draft text actually sent in the finish frame (`null` when none went out); ChatComposer
  // reads it at settle to decide whether an accepted turn may clear the composer draft.
  const submittedDraftRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    scopeRef.current = scope;
    accountRef.current = account;
    acceptedRef.current = onAccepted;
    getDraftTextRef.current = getDraftText;
  }, [scope,account,onAccepted,getDraftText]);

  const clearCaptureTimers = useCallback((turn: Turn) => {
    clearTimeout(turn.firstFrameTimer);
    turn.firstFrameTimer = undefined;
    clearTimeout(turn.captureRebuildTimer);
    turn.captureRebuildTimer = undefined;
    clearTimeout(turn.stateRecoveryTimer);
    turn.stateRecoveryTimer = undefined;
  }, []);

  const closeContextInstance = useCallback((ctx: AudioContext | null | undefined) => {
    if (!ctx) return;
    if (sharedContextRef.current === ctx) sharedContextRef.current = null;
    if (workletLoadedContextRef.current === ctx) workletLoadedContextRef.current = null;
    ctx.onstatechange = null;
    if (ctx.state !== 'closed') {
      void ctx.close().catch(() => console.warn('[voice] Audio context did not close'));
    }
  }, []);

  const closeSharedContext = useCallback(() => {
    const shared = sharedContextRef.current;
    const loaded = workletLoadedContextRef.current;
    sharedContextRef.current = null;
    workletLoadedContextRef.current = null;
    closeContextInstance(shared);
    if (loaded && loaded !== shared) closeContextInstance(loaded);
  }, [closeContextInstance]);

  const stopAudio = useCallback((turn: Turn) => {
    resetMeter();
    clearCaptureTimers(turn);
    if (!turnRef.current || turnRef.current === turn) {
      setVoiceCaptureActive(false);
    }
    const hadCaptureNode = Boolean(turn.capture);
    turn.stream?.getTracks().forEach((track) => {track.onended = null; track.onmute = null; track.stop();});
    turn.stream = undefined;
    if (turn.capture) {
      turn.capture.port.onmessage = null;
      turn.capture.onprocessorerror = null;
      turn.capture.disconnect();
      turn.capture = undefined;
    }
    if (turn.source) {turn.source.disconnect(); turn.source = undefined;}
    if (turn.context) {
      const ctx = turn.context;
      ctx.onstatechange = null;
      turn.context = undefined;
      // Keep a healthy shared AudioContext running on desktop once capture was established;
      // close uncached contexts (iOS) or any context whose setup aborted before capture started.
      if (!hadCaptureNode || ctx !== sharedContextRef.current || ctx.state !== 'running') {
        closeContextInstance(ctx);
      }
    }
  }, [clearCaptureTimers, closeContextInstance, resetMeter]);
  const dispose = useCallback((turn: Turn, reason?: string, preserve = false) => {
    if (turnRef.current !== turn) return;
    turnRef.current = null;
    if (turn.intent !== 'finished' && turn.socket) {
      lastAbortedRequestRef.current = { account: turn.account, requestId: turn.requestId };
    }
    turn.abort.abort();
    clearTimeout(turn.timer);
    clearCaptureTimers(turn);
    turn.preBuffer.length = 0;
    stopAudio(turn);
    // Any failure with zero sent frames or pure digital-zero frames invalidates the cached context.
    if ((!turn.seq || !turn.hasNonZeroAudio) && reason) closeSharedContext();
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
    syncTranscript(preserve ? turn : null);
  }, [clearCaptureTimers, closeSharedContext, stopAudio, syncTranscript]);
  const receiveReceipt = useCallback((turn: Turn, receipt: {status?: string; code?: string; sessionId?: string; clientRequestId?: string}) => {
    if (turnRef.current !== turn || accountRef.current !== turn.account || receipt.clientRequestId !== turn.requestId || receipt.sessionId !== turn.target?.sessionId) return false;
    if (!['accepted', 'uncertain', 'failed', 'rejected', 'cancelled'].includes(receipt.status ?? '')) return false;
    recordVoiceDiagnostic('receipt', {
      elapsedMs: Math.round(performance.now() - turn.startedAt),
      code: receipt.code || receipt.status,
      seq: turn.seq,
    });
    if (receipt.status === 'accepted') {
      if (lastAbortedRequestRef.current?.requestId === turn.requestId) lastAbortedRequestRef.current = null;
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
      syncTranscript(null);
      return true;
    }
    if (turn.target) forgetVoiceReceipt(turn.account,turn.target.sessionId,turn.requestId);
    dispose(turn, receipt.status === 'cancelled' ? undefined : receipt.code || receipt.status, receipt.status !== 'cancelled');
    return true;
  }, [dispose, stopAudio, syncTranscript]);
  const checkReceipt = useCallback(async (turn: Turn) => {
    if (turnRef.current !== turn || accountRef.current !== turn.account || turn.checking) return;
    turn.checking = true;
    clearTimeout(turn.timer);
    stopAudio(turn);
    setState('uncertain');
    setError(null);
    // Do not replay start/finish or offer partial as a draft while delivery is unknown.
    try {
      let maxAttempts = 10;
      for (let attempt = 0; attempt < maxAttempts && turnRef.current === turn && accountRef.current === turn.account && !turn.abort.signal.aborted; attempt++) {
        try {
          const response = await api.voice.asrStatus(turn.requestId);
          if (response.status === 404) {
            turn.confirmedUnknown = true;
            if (turn.target) forgetVoiceReceipt(turn.account, turn.target.sessionId, turn.requestId);
            return;
          }
          if (response.ok) {
            const payload = await response.json() as { status?: string; code?: string; sessionId?: string; clientRequestId?: string };
            if (receiveReceipt(turn, payload)) return;
            if ((payload.status === 'finalizing' || payload.status === 'submitting') && maxAttempts < 20) {
              maxAttempts = 20;
            }
          }
        } catch {
          if (attempt === maxAttempts - 1) console.warn('[voice] Receipt query retries exhausted');
        }
        const pause = RECEIPT_POLL_DELAYS_MS[Math.min(attempt, RECEIPT_POLL_DELAYS_MS.length - 1)];
        if (attempt < maxAttempts - 1 && pause !== undefined) await wait(pause, turn.abort.signal);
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
    // The frozen draft rides only to hosts that advertised the capability; without the
    // flag (older host) the turn stays transcript-only and the composer keeps its draft.
    // A draft past the character cap would overflow the socket's frame limit and close the
    // connection as a plain cancel, losing the already-shown transcript — fail the turn
    // locally instead so the transcript and draft both land back in the composer.
    if (turn.supportsDraft && turn.draftText && turn.draftText.length > VOICE_MAX_DRAFT_CHARS) {
      dispose(turn, 'draft_too_long', true);
      return;
    }
    const draftText = turn.supportsDraft && turn.draftText ? turn.draftText : undefined;
    turn.intent = 'finished';
    if (turn.target) rememberVoiceReceipt(turn.account,turn.target.sessionId,turn.requestId);
    clearTimeout(turn.timer);
    recordVoiceDiagnostic('finish_sent', {
      elapsedMs: Math.round(performance.now() - turn.startedAt),
      seq: turn.seq,
      bufferedAmount: turn.socket?.bufferedAmount,
    });
    try {
      turn.socket?.send(JSON.stringify({type:'finish', turnId:turn.turnId,lastSeq:turn.seq - 1, ...(draftText ? { draft: draftText } : {})}));
      submittedDraftRef.current = draftText ?? null;
    } catch { submittedDraftRef.current = null; void checkReceipt(turn); return; }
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
    sendSocketCancel(turn);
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
    sendSocketCancel(turn);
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
    if (lastAbortedRequestRef.current && lastAbortedRequestRef.current.account !== account) {
      lastAbortedRequestRef.current = null;
    }
    if (turnRef.current) return;
    syncTranscript(null); setError(null);
    const pending = readVoiceReceipt(account,scope);
    if (!account || !scope || !pending) return;
    const recovery: Turn = {
      requestId:pending.clientRequestId, account, scope, target:{sessionId:scope,options:{}},
      abort:new AbortController(),intent:'finished',startedAt:performance.now(),seq:0,preBuffer:[],silentFrames:0,segments:new Map(),
    };
    turnRef.current = recovery;
    void checkReceipt(recovery);
  }, [scope, account, cancel, dispose, checkReceipt, syncTranscript]);
  useEffect(() => {
    // Close any cached running AudioContext before the page goes to background so iOS/WebKit
    // never suspends an active audio graph in the background. Desktop window focus shifts
    // while visible (e.g., reading code in an adjacent window or DevTools) must NOT kill capture.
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
    const generation = getChatDraftSessionGeneration();
    const unsubscribe = subscribeToChatDrafts(() => {
      if (generation !== getChatDraftSessionGeneration()) {
        clearVoiceReceipts();
        lastAbortedRequestRef.current = null;
        const turn = turnRef.current;
        if (turn) dispose(turn);
      }
    });
    const authChanged = (event: Event) => {
      if (event.type === 'storage' && (event as StorageEvent).key !== 'auth-token') return;
      if (event.type === AUTH_TOKEN_REFRESHED_EVENT || event.type === 'storage') {
        if (IS_PLATFORM || accountRef.current === getAuthTokenAccountScope()) return;
      }
      lastAbortedRequestRef.current = null;
      const turn = turnRef.current;
      if (turn) dispose(turn);
    };
    const authEvents = [AUTH_ACCOUNT_CHANGED_EVENT,AUTH_SESSION_EXPIRED_EVENT,AUTH_TOKEN_REFRESHED_EVENT,'storage'];
    authEvents.forEach(event=>window.addEventListener(event,authChanged));
    document.addEventListener('visibilitychange', invisible);
    window.addEventListener('pagehide', pageHide);
    return () => {
      unsubscribe();
      authEvents.forEach(event=>window.removeEventListener(event,authChanged));
      document.removeEventListener('visibilitychange', invisible);
      window.removeEventListener('pagehide', pageHide);
      const turn = turnRef.current;
      if (turn) dispose(turn);
      setVoiceCaptureActive(false);
      closeSharedContext();
    };
  }, [interrupt, closeSharedContext, dispose]);

  const start = useCallback(async (trigger?: VoiceStartTrigger) => {
    const startTrigger = typeof trigger === 'string' ? trigger : undefined;
    const current = turnRef.current;
    if (
      current &&
      current.intent === 'finished' &&
      !current.checking &&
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
        abort: new AbortController(), intent: 'finished', startedAt: performance.now(), seq: 0, preBuffer: [], silentFrames: 0, segments: new Map(),
      };
      turnRef.current = recovery;
      void checkReceipt(recovery);
      return;
    }
    setError(null);
    syncTranscript(null);
    const AudioCtx = getAudioContextConstructor();
    if (!globalThis.isSecureContext || !crypto.randomUUID || !navigator.mediaDevices?.getUserMedia || !AudioCtx || typeof AudioWorkletNode === 'undefined') {
      setError('microphone_unavailable');
      return;
    }
    setState('connecting');
    const priorAborted = lastAbortedRequestRef.current?.account === accountRef.current
      ? lastAbortedRequestRef.current.requestId
      : undefined;
    const turn: Turn = {
      requestId: `${Date.now()}-${crypto.randomUUID()}`,
      ...(priorAborted ? { replaceRequestId: priorAborted } : {}),
      scope: scopeRef.current,
      account: accountRef.current,
      abort: new AbortController(), intent: 'record', startedAt: performance.now(), seq: 0, preBuffer: [], silentFrames: 0, segments: new Map(),
    };
    turnRef.current = turn;
    setVoiceCaptureActive(true);
    voicePlayer.stop();
    if (typeof speechSynthesis !== 'undefined' && (speechSynthesis.speaking || speechSynthesis.pending)) {
      try {
        speechSynthesis.cancel();
      } catch {
        recordVoiceDiagnostic('speech_cancel_failed');
      }
    }
    const reportResumeFailure = (error: unknown) => {
      recordVoiceDiagnostic('context_resume_failed', {
        code: error instanceof DOMException ? error.name : 'audio_context_failed',
      });
    };
    if (isIosDevice()) {
      closeNotificationAudioContext();
    } else if (sharedContextRef.current && sharedContextRef.current.state !== 'running' && sharedContextRef.current.state !== 'closed') {
      // Unlock an existing desktop shared AudioContext synchronously inside the user-gesture call stack.
      void sharedContextRef.current.resume().catch(reportResumeFailure);
    }
    const live = () => turnRef.current === turn && accountRef.current === turn.account && !turn.abort.signal.aborted;
    const fail = (
      code: string,
      details?: { phase?: 'gum' | 'audio' | 'target' | 'ws'; errorName?: string; errorMessage?: string },
    ) => {
      if (!live()) return;
      recordVoiceDiagnostic('fail', {
        elapsedMs: Math.round(performance.now() - turn.startedAt),
        code,
        ...(startTrigger ? { trigger: startTrigger } : {}),
        ...(details?.phase ? { phase: details.phase } : {}),
        ...(details?.errorName ? { errorName: details.errorName } : {}),
        ...(details?.errorMessage ? { errorMessage: details.errorMessage } : {}),
        ...readPageContext(),
        seq: turn.seq,
        preBuffer: turn.preBuffer.length,
        bufferedAmount: turn.socket?.bufferedAmount,
        contextState: turn.context?.state,
      });
      if (!turn.capture && turn.context) {
        closeContextInstance(turn.context);
        turn.context = undefined;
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
    let phase: 'gum' | 'audio' | 'target' | 'ws' = 'gum';
    const stallCapture = () => {
      if (!live() || turn.intent !== 'record') return;
      recordVoiceDiagnostic('capture_stalled', {
        elapsedMs: Math.round(performance.now() - turn.startedAt),
        contextState: turn.context?.state,
        processStarted: Boolean(turn.processStarted),
        ...(turn.processStarted ? { emptyInput: Boolean(turn.emptyInput) } : {}),
        ...(turn.captureRebuilt ? { rebuilt: true } : {}),
        ...(turn.silentFrames > 0 ? { silentFrames: turn.silentFrames } : {}),
      });
      sendSocketCancel(turn);
      dispose(turn, 'capture_stalled');
    };
    const markCaptureReady = () => {
      if (turn.captureReady || !live() || turn.intent !== 'record') return;
      turn.captureReady = true;
      recordVoiceDiagnostic('capture_ready', {
        elapsedMs: Math.round(performance.now() - turn.startedAt),
      });
      setState('recording');
    };
    const attachAudioGraph = (context: AudioContext, stream: MediaStream) => {
      const capture = turn.capture = new AudioWorkletNode(context, 'asr-pcm', {numberOfInputs:1, numberOfOutputs:1, channelCount:1});
      const source = turn.source = context.createMediaStreamSource(stream);
      capture.port.onmessage = ({data: frame}) => {
        if (!live() || turn.capture !== capture) return;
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
          if (turn.captureRebuildTimer) {
            clearTimeout(turn.captureRebuildTimer);
            turn.captureRebuildTimer = undefined;
          }
          if (turn.intent === 'finished') return;
          const samples = frame.samples as Int16Array;
          if (!samples.length || samples.length > VOICE_FRAME_SAMPLES) { fail('frame_size_invalid'); return; }
          if (hasNonZeroSample(samples)) {
            turn.hasNonZeroAudio = true;
            turn.silentFrames = 0;
            markCaptureReady();
          } else if (!turn.hasNonZeroAudio && turn.intent === 'record') {
            turn.silentFrames++;
            if (turn.silentFrames === SILENT_REBUILD_FRAMES && !turn.captureRebuilt) {
              void rebuildAudioCapture('silent_frames');
              return;
            }
            if (turn.silentFrames >= SILENT_STALL_FRAMES) {
              stallCapture();
              return;
            }
          }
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
            ...(typeof frame.nonZeroSamples === 'number' ? { nonZeroSamples: frame.nonZeroSamples } : {}),
          });
          completeFlush(turn);
        }
      };
      capture.onprocessorerror = () => { closeContextInstance(context); fail('microphone'); };
      context.onstatechange = () => {
        if (!live() || turn.context !== context || turn.intent !== 'record') return;
        if (context.state === 'running') {
          if (turn.stateRecoveryTimer) {
            clearTimeout(turn.stateRecoveryTimer);
            turn.stateRecoveryTimer = undefined;
            recordVoiceDiagnostic('context_recovered', {
              elapsedMs: Math.round(performance.now() - turn.startedAt),
            });
          }
          return;
        }
        if (context.state === 'closed') {
          clearTimeout(turn.stateRecoveryTimer);
          turn.stateRecoveryTimer = undefined;
          closeContextInstance(context);
          fail('microphone');
          return;
        }
        // Transient iOS/Bluetooth route switches briefly suspend or interrupt the context; attempt self-resume with a grace window.
        void context.resume().catch(reportResumeFailure);
        if (!turn.stateRecoveryTimer) {
          turn.stateRecoveryTimer = setTimeout(() => {
            turn.stateRecoveryTimer = undefined;
            if (!live() || turn.context !== context || turn.intent !== 'record') return;
            if (context.state === 'running') return;
            closeContextInstance(context);
            fail('microphone');
          }, STATE_RECOVERY_GRACE_MS);
        }
      };
      source.connect(capture);
      capture.connect(context.destination); // worklet output is silent, and must be pulled.
    };
    const rebuildAudioCapture = async (reason: 'zero_frames' | 'silent_frames') => {
      if (!live() || turn.intent !== 'record' || turn.captureRebuilt || !turn.stream) return;
      const tracksLive = turn.stream.getTracks().every((track) => (track as { readyState?: string }).readyState !== 'ended');
      if (!tracksLive) return;
      turn.captureRebuilt = true;
      clearTimeout(turn.stateRecoveryTimer);
      turn.stateRecoveryTimer = undefined;
      if (turn.capture) {
        turn.capture.port.onmessage = null;
        turn.capture.onprocessorerror = null;
        turn.capture.disconnect();
        turn.capture = undefined;
      }
      if (turn.source) {
        turn.source.disconnect();
        turn.source = undefined;
      }
      if (turn.context) {
        closeContextInstance(turn.context);
        turn.context = undefined;
      }
      let freshContext: AudioContext | undefined;
      try {
        freshContext = new AudioCtx();
        turn.context = freshContext;
        if (!freshContext.audioWorklet?.addModule) throw new Error('microphone_unavailable');
        if (freshContext.state !== 'running') {
          await withStageTimeout(freshContext.resume(), AUDIO_RESUME_TIMEOUT_MS, turn.abort.signal);
        }
        if (!live() || turn.context !== freshContext) {
          closeContextInstance(freshContext);
          return;
        }
        if ((freshContext.state as string) !== 'running') throw new Error('audio_context_failed');
        await withStageTimeout(freshContext.audioWorklet.addModule('/asr-pcm-worklet.js'), WORKLET_LOAD_TIMEOUT_MS, turn.abort.signal);
        if (!live() || turn.context !== freshContext || turn.intent !== 'record' || !turn.stream) {
          closeContextInstance(freshContext);
          return;
        }
        if (!isIosDevice()) {
          sharedContextRef.current = freshContext;
        }
        workletLoadedContextRef.current = freshContext;
        attachAudioGraph(freshContext, turn.stream);
        if (reason === 'silent_frames') {
          clearTimeout(turn.firstFrameTimer);
          turn.firstFrameTimer = setTimeout(() => {
            turn.firstFrameTimer = undefined;
            if (!live() || turn.intent !== 'record' || turn.hasNonZeroAudio) return;
            stallCapture();
          }, CAPTURE_STALL_MS - CAPTURE_REBUILD_MS);
        }
        recordVoiceDiagnostic('capture_rebuild', {
          elapsedMs: Math.round(performance.now() - turn.startedAt),
          code: reason,
          contextState: freshContext.state,
          sampleRate: freshContext.sampleRate,
        });
      } catch (rebuildErr) {
        closeContextInstance(freshContext);
        if (!live()) return;
        if ((rebuildErr as { message?: string })?.message === 'cancelled') return;
        if (!turn.seq && !turn.preBuffer.length) stallCapture();
        else fail(classifyVoiceError(rebuildErr, 'audio'));
      }
    };
    try {
      turn.timer = setTimeout(() => fail('connect_timeout'), CONNECT_TIMEOUT_MS);
      // Request microphone permission first (on iOS PWA, getUserMedia switches the audio
      // session to PlayAndRecord; creating AudioContext / addModule before permission can wedge).
      const reusedContext = Boolean(sharedContextRef.current && sharedContextRef.current.state !== 'closed');
      recordVoiceDiagnostic('start', {
        reusedContext,
        contextState: sharedContextRef.current?.state,
        ...(startTrigger ? { trigger: startTrigger } : {}),
        ...readPageContext(),
      });
      const stream = await navigator.mediaDevices.getUserMedia({audio:{channelCount:1, echoCancellation:true, noiseSuppression:true}});
      if (!live()) { stream.getTracks().forEach(track => track.stop()); setVoiceCaptureActive(false); return; }
      turn.stream = stream;
      recordVoiceDiagnostic('gum_done', { elapsedMs: Math.round(performance.now() - turn.startedAt) });

      phase = 'audio';
      let context = sharedContextRef.current && sharedContextRef.current.state !== 'closed'
        ? sharedContextRef.current
        : new AudioCtx();
      turn.context = context;
      if (!context.audioWorklet?.addModule) {
        closeContextInstance(context);
        throw new Error('microphone_unavailable');
      }
      if (context.state !== 'running') {
        try {
          await withStageTimeout(context.resume(), AUDIO_RESUME_TIMEOUT_MS, turn.abort.signal);
        } catch {
          /* fall through to clean recreation below */
        }
        if (!live()) { closeContextInstance(context); return; }
        recordVoiceDiagnostic('resume_done', { elapsedMs: Math.round(performance.now() - turn.startedAt), contextState: context.state });
      }
      // iOS Safari/WebKit can fail to resume a previously suspended/interrupted AudioContext; close it and recreate cleanly.
      if (context.state !== 'running') {
        recordVoiceDiagnostic('context_recreate', {
          elapsedMs: Math.round(performance.now() - turn.startedAt),
          contextState: context.state,
        });
        closeContextInstance(context);
        context = new AudioCtx();
        turn.context = context;
        if (!context.audioWorklet?.addModule) {
          closeContextInstance(context);
          throw new Error('microphone_unavailable');
        }
        await withStageTimeout(context.resume(), AUDIO_RESUME_TIMEOUT_MS, turn.abort.signal);
        if (!live()) { closeContextInstance(context); return; }
        if ((context.state as string) !== 'running') {
          closeContextInstance(context);
          throw new Error('audio_context_failed');
        }
      }
      if (workletLoadedContextRef.current !== context) {
        await withStageTimeout(context.audioWorklet.addModule('/asr-pcm-worklet.js'), WORKLET_LOAD_TIMEOUT_MS, turn.abort.signal);
        if (!live()) { closeContextInstance(context); return; }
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

      // Start local capture immediately on mic grant, but keep the UI in `connecting`
      // until the worklet delivers the first non-zero PCM frame so the user only sees
      // the green recording state once audio is genuinely flowing into preBuffer/socket.
      attachAudioGraph(context, stream);
      // Attempt one silent in-place audio graph rebuild at 800ms before surfacing capture_stalled at 2s.
      turn.captureRebuildTimer = setTimeout(() => {
        turn.captureRebuildTimer = undefined;
        if (!live() || turn.intent !== 'record' || turn.seq > 0 || turn.preBuffer.length > 0) return;
        void rebuildAudioCapture('zero_frames');
      }, CAPTURE_REBUILD_MS);
      turn.firstFrameTimer = setTimeout(() => {
        turn.firstFrameTimer = undefined;
        if (!live() || turn.intent !== 'record' || turn.seq > 0 || turn.preBuffer.length > 0) return;
        stallCapture();
      }, CAPTURE_STALL_MS);

      // Prepare target session and request single-use voice ticket in parallel while recording locally.
      phase = 'target';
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
      phase = 'ws';
      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = turn.socket = new WebSocket(`${protocol}//${location.host}/ws/voice`, [VOICE_PROTOCOL, `ticket.${ticket}`]);
      socket.onopen = () => {
        if (!live()) return;
        try {
          socket.send(JSON.stringify({
            type: 'start',
            v: VOICE_VERSION,
            clientRequestId: turn.requestId,
            ...(turn.replaceRequestId ? { replaceClientRequestId: turn.replaceRequestId } : {}),
            sessionId: target.sessionId,
            options: target.options,
          }));
          if (turn.replaceRequestId && lastAbortedRequestRef.current?.requestId === turn.replaceRequestId) {
            lastAbortedRequestRef.current = null;
          }
        } catch {
          fail('connection');
        }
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
            // Keep the 2s flush deadline intact if finish() already armed it before ready arrived.
            if (turn.intent === 'record') clearTimeout(turn.timer);
            turn.turnId = message.turnId;
            turn.supportsDraft = message.supportsDraft === true;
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
              syncTranscript(turn);
            }
          }
        } catch (e) {
          fail(classifyVoiceError(e, 'ws'));
        }
      };
    } catch(e) {
      if (!live()) return;
      if ((e as { message?: string })?.message === 'cancelled') {
        dispose(turn);
        return;
      }
      fail(classifyVoiceError(e, phase), { phase, ...sanitizeDiagnosticError(e) });
      if (phase === 'gum') {
        probeGumFailureContext(turn.startedAt, startTrigger);
      }
    }
  }, [prepareTarget, checkReceipt, closeContextInstance, completeFlush, dispose, receiveReceipt, sendFinish, syncTranscript, updateMeter]);

  const finish = useCallback(() => {
    const turn = turnRef.current;
    if (!turn || turn.intent !== 'record') return;
    if (!turn.capture) {
      recordVoiceDiagnostic('finish_not_ready', {
        elapsedMs: Math.round(performance.now() - turn.startedAt),
      });
      sendSocketCancel(turn);
      dispose(turn, 'mic_not_ready');
      return;
    }
    resetMeter();
    clearCaptureTimers(turn);
    // Freeze the pre-voice draft at release: flush and ready waits can outlast the
    // gesture, and whatever the composer holds later is not what the user dictated onto.
    turn.draftText = getDraftTextRef.current?.() ?? '';
    submittedDraftRef.current = null;
    turn.intent = 'flush';
    setState('finalizing');
    clearTimeout(turn.timer);
    turn.timer = setTimeout(() => {
      if (turnRef.current !== turn || turn.flushed) return;
      recordVoiceDiagnostic('flush_timeout', {
        elapsedMs: Math.round(performance.now() - turn.startedAt),
        seq: turn.seq,
        preBuffer: turn.preBuffer.length,
      });
      sendSocketCancel(turn);
      dispose(turn, 'flush_timeout', true);
    }, FLUSH_TIMEOUT_MS);
    turn.capture.port.postMessage('flush');
  }, [clearCaptureTimers, dispose, resetMeter]);

  const toggle = useCallback(() => {
    if (state === 'idle') void start('click');
    else if (state === 'connecting' || state === 'recording') finish();
    else if (state === 'uncertain' && turnRef.current) void checkReceipt(turnRef.current);
  }, [state, start, finish, checkReceipt]);

  const dismiss = useCallback(() => {
    const turn = turnRef.current;
    if (state === 'uncertain' && turn?.target && turn.intent === 'finished') {
      if (turn.checking) return;
      forgetVoiceReceipt(turn.account, turn.target.sessionId, turn.requestId);
      dispose(turn);
      return;
    }
    syncTranscript(null);
    setError(null);
  }, [dispose, state, syncTranscript]);
  return {state, text, finalText, partialText, error, meterRef, waveformRef, cursorRef, submittedDraftRef, start, finish, cancel, interrupt, toggle, dismiss};
}
