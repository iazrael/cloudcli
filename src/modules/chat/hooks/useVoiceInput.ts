import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { AUTH_SESSION_EXPIRED_EVENT, AUTH_TOKEN_REFRESHED_EVENT, getAuthTokenAccountScope } from '@/shared/authToken';
import { AUTH_ACCOUNT_CHANGED_EVENT, VOICE_WAVE_HISTORY_SIZE } from '@/shared/constants';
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
  seq: number;
  intent: 'record' | 'flush' | 'finished';
  segments: Map<number, { revision: number; text: string; final: boolean }>;
  timer?: ReturnType<typeof setTimeout>;
  checking?: boolean;
  confirmedUnknown?: boolean;
};

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const subtitles = (turn: Turn) => [...turn.segments].sort(([a], [b]) => a - b).map(([, segment]) => segment.text).filter(Boolean).join(' ');

/** ChatComposer's independent voice turn: PCM goes only to the authenticated CloudCLI
 * socket and authoritative submission happens on the host, never via the text composer. */
export function useVoiceInput(
  scope: string | null,
  prepareTarget?: (signal: AbortSignal, bindTarget: (target: VoiceTurnTarget) => void) => Promise<VoiceTurnTarget>,
  onAccepted?: (sessionId: string) => void,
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
  const resetMeter = useCallback(() => {
    meterRef.current?.style.setProperty('--voice-level', '0');
    waveformRef.current?.style.setProperty('--voice-level', '0');
    waveLevels.current.fill(0);
    for (let i = 0; i < waveLevels.current.length; i++) {
      waveformRef.current?.style.setProperty(`--wave-${i}`, '0');
    }
    meterClock.current = -Infinity;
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

  const stopAudio = useCallback((turn: Turn) => {
    resetMeter();
    turn.stream?.getTracks().forEach((track) => {track.onended = null; track.onmute = null; track.stop();});
    if (turn.capture) {turn.capture.port.onmessage = null; turn.capture.disconnect(); turn.capture = undefined;}
    if (turn.source) {turn.source.disconnect(); turn.source = undefined;}
    if (turn.context) {
      turn.context.onstatechange = null;
      if (turn.context.state !== 'closed') void turn.context.close().catch(() => console.warn('[voice] Audio context did not close'));
      turn.context = undefined;
    }
  }, [resetMeter]);
  const dispose = useCallback((turn: Turn, reason?: string, preserve = false) => {
    if (turnRef.current !== turn) return;
    turnRef.current = null;
    turn.abort.abort();
    clearTimeout(turn.timer);
    stopAudio(turn);
    if (turn.socket && turn.socket.readyState < WebSocket.CLOSING) turn.socket.close();
    setState('idle');
    setError(reason ?? null);
    setText(preserve ? subtitles(turn) : '');
  }, [stopAudio]);
  const receiveReceipt = useCallback((turn: Turn, receipt: {status?: string; code?: string; sessionId?: string; clientRequestId?: string}) => {
    if (turnRef.current !== turn || accountRef.current !== turn.account || receipt.clientRequestId !== turn.requestId || receipt.sessionId !== turn.target?.sessionId) return false;
    if (receipt.status === 'accepted') {
      if (turn.target) forgetVoiceReceipt(turn.account,turn.target.sessionId,turn.requestId);
      const original = turn.target?.sessionId;
      dispose(turn);
      if (original) acceptedRef.current?.(original);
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
      for (let attempt = 0; attempt < 10 && turnRef.current === turn && accountRef.current === turn.account; attempt++) {
        try {
          const response = await api.voice.asrStatus(turn.requestId);
          if (response.ok && receiveReceipt(turn, await response.json())) return;
        } catch {
          if (attempt === 9) console.warn('[voice] Receipt query retries exhausted');
        }
        await delay(1000);
      }
    } finally {
      turn.checking = false;
      if (turnRef.current === turn) setError('uncertain');
    }
  }, [receiveReceipt, stopAudio]);
  const cancel = useCallback(() => {
    const turn = turnRef.current;
    if (!turn || turn.intent === 'finished') return;
    if (turn.turnId && turn.socket?.readyState === WebSocket.OPEN) {
      try { turn.socket.send(JSON.stringify({type:'cancel', turnId:turn.turnId})); } catch { /* closing socket also cancels unsubmitted capture */ }
    }
    dispose(turn);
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
      abort:new AbortController(),intent:'finished',seq:0,segments:new Map(),
    };
    turnRef.current = recovery;
    void checkReceipt(recovery);
  }, [scope, account, cancel, dispose, checkReceipt]);
  useEffect(() => {
    const invisible = () => { if (document.visibilityState !== 'visible') cancel(); };
    const blur = () => { if (turnRef.current?.capture) cancel(); };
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
    window.addEventListener('pagehide', cancel);
    return () => {
      unsubscribe();
      authEvents.forEach(event=>window.removeEventListener(event,authChanged));
      document.removeEventListener('visibilitychange', invisible);
      window.removeEventListener('blur', blur);
      window.removeEventListener('pagehide', cancel);
      const turn = turnRef.current;
      if (turn) dispose(turn);
    };
  }, [cancel, dispose]);

  const start = useCallback(async () => {
    if (turnRef.current || !scopeRef.current || !accountRef.current || !prepareTarget) return;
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
      abort: new AbortController(), intent: 'record', seq: 0, segments: new Map(),
    };
    turnRef.current = turn;
    const live = () => turnRef.current === turn && accountRef.current === turn.account && !turn.abort.signal.aborted;
    const fail = (code: string) => {
      if (turn.intent === 'finished') void checkReceipt(turn);
      else dispose(turn, code, true);
    };
    try {
      turn.timer = setTimeout(() => fail('timeout'), 15000);
      // Resume during the original user gesture (not after a permission prompt or network turn).
      turn.context = new AudioContext();
      const resume = turn.context.resume();
      void resume.catch(() => { if (live()) fail('microphone'); });
      // Request permission from the gesture before opening a server-side stream;
      // a slow permission dialog cannot consume its first-frame deadline.
      const stream = await navigator.mediaDevices.getUserMedia({audio:{channelCount:1, echoCancellation:true, noiseSuppression:true}});
      if (!live()) { stream.getTracks().forEach(track => track.stop()); return; }
      turn.stream = stream;
      await resume;
      if (!live()) return;
      stream.getTracks().forEach(track => {track.onended = () => fail('microphone'); track.onmute = () => fail('microphone');});
      await turn.context.audioWorklet.addModule('/asr-pcm-worklet.js');
      if (!live()) return;
      const target = await prepareTarget(turn.abort.signal, (target) => {turn.target = target;});
      if (!live()) return;
      turn.target = target;
      const ticketResponse = await api.voice.asrTicket(turn.abort.signal);
      if (!ticketResponse.ok) throw new Error(ticketResponse.status === 404 ? 'refresh' : 'ticket');
      const {ticket} = await ticketResponse.json();
      if (!live()) return;
      if (typeof ticket !== 'string' || !ticket) throw new Error('ticket');
      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = turn.socket = new WebSocket(`${protocol}//${location.host}/ws/voice`, [VOICE_PROTOCOL, `ticket.${ticket}`]);
      socket.onopen = () => {
        if (!live()) return;
        try {socket.send(JSON.stringify({type:'start', v:VOICE_VERSION, clientRequestId:turn.requestId,...target}));} catch {fail('connection');}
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
            clearTimeout(turn.timer);
            turn.turnId = message.turnId;
            // No microphone frames, even buffered ones, until the server opens the turn.
            const context = turn.context!;
            const capture = turn.capture = new AudioWorkletNode(context, 'asr-pcm', {numberOfInputs:1, numberOfOutputs:1, channelCount:1});
            const source = turn.source = context.createMediaStreamSource(stream);
            capture.port.onmessage = ({data: frame}) => {
              if (!live() || socket.readyState !== WebSocket.OPEN) return;
              if (frame.type === 'pcm') {
                if (turn.intent === 'finished') return;
                const samples = frame.samples as Int16Array;
                if (socket.bufferedAmount > 32000 || samples.length > VOICE_FRAME_SAMPLES || !samples.length) { fail('overload'); return; }
                const binary = new ArrayBuffer(VOICE_HEADER_BYTES + samples.length * 2);
                const view = new DataView(binary);
                view.setUint32(0, VOICE_VERSION, true);
                view.setUint32(4, turn.seq++, true);
                const now = performance.now();
                const sampleMeter = turn.intent === 'record' && now - meterClock.current >= 100;
                let squares = 0;
                for (let i = 0; i < samples.length; i++) {
                  view.setInt16(VOICE_HEADER_BYTES + i * 2, samples[i], true);
                  if (sampleMeter) squares += (samples[i] / 32768) ** 2;
                }
                if (sampleMeter) {
                  meterClock.current = now;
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
                }
                try {socket.send(binary);} catch {fail('connection');}
              } else if (frame.type === 'flushed' && turn.intent === 'flush') {
                if (!turn.seq) { dispose(turn, 'empty'); return; }
                turn.intent = 'finished';
                if (turn.target) rememberVoiceReceipt(turn.account,turn.target.sessionId,turn.requestId);
                clearTimeout(turn.timer);
                try {
                  socket.send(JSON.stringify({type:'finish', turnId:turn.turnId,lastSeq:turn.seq - 1}));
                } catch { void checkReceipt(turn); return; }
                stopAudio(turn);
                turn.timer = setTimeout(() => void checkReceipt(turn), 8000);
              }
            };
            capture.onprocessorerror = () => fail('microphone');
            context.onstatechange = () => {
              if (live() && turn.intent === 'record' && context.state !== 'running') fail('microphone');
            };
            source.connect(capture);
            capture.connect(context.destination); // worklet output is silent, and must be pulled.
            setState('recording');
            turn.timer = setTimeout(() => fail('timeout'), VOICE_MAX_AUDIO_SECONDS * 1000);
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
  }, [prepareTarget, checkReceipt, dispose, receiveReceipt, stopAudio]);

  const finish = useCallback(() => {
    const turn = turnRef.current;
    if (!turn || turn.intent !== 'record') return;
    // Release while permission, setup, or network is pending: never submit unseen audio.
    if (!turn.capture) { cancel(); return; }
    resetMeter();
    turn.intent = 'flush';
    setState('finalizing');
    clearTimeout(turn.timer);
    turn.timer = setTimeout(() => dispose(turn, 'timeout', true), 2000);
    turn.capture.port.postMessage('flush');
  }, [cancel, dispose, resetMeter]);

  const toggle = useCallback(() => {
    if (state === 'idle') void start();
    else if (state === 'connecting' || state === 'recording') finish();
    else if (state === 'uncertain' && turnRef.current) void checkReceipt(turnRef.current);
  }, [state, start, finish, checkReceipt]);

  const dismiss = () => {
    const turn = turnRef.current;
    if (state === 'uncertain' && turn?.target && turn.intent === 'finished') {
      if (turn.checking) return;
      if (turn.confirmedUnknown) forgetVoiceReceipt(turn.account, turn.target.sessionId, turn.requestId);
      dispose(turn);
      return;
    }
    setText('');
    setError(null);
  };
  return {state, text, error, meterRef, waveformRef, start, finish, cancel, toggle, dismiss};
}
