import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';

import { api } from '@/shared/api';
import { getChatDraftSessionGeneration, subscribeToChatDrafts } from '@/shared/chatDrafts';
import type { VoiceInputState, VoiceTurnTarget } from '@/shared/types';
import { VOICE_PROTOCOL, VOICE_VERSION, VOICE_FRAME_SAMPLES, VOICE_HEADER_BYTES, VOICE_SAMPLE_RATE, VOICE_MAX_AUDIO_SECONDS } from '@shared/protocol/voice';
import type { VoiceServerMessage } from '@shared/protocol/voice';

type Turn = {
  requestId: string;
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
};

const pendingReceipts = new Map<string, {requestId: string; expiresAt: number; generation:number}>();

function pendingFor(scope: string | null) {
  for (const [key,pending] of pendingReceipts) {
    if (pending.expiresAt <= Date.now() || pending.generation !== getChatDraftSessionGeneration()) pendingReceipts.delete(key);
  }
  return scope ? pendingReceipts.get(scope) : undefined;
}

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const subtitles = (turn: Turn) => [...turn.segments].sort(([a], [b]) => a - b).map(([, segment]) => segment.text).filter(Boolean).join(' ');

/** ChatComposer's independent voice turn: PCM goes only to the authenticated CloudCLI
 * socket and authoritative submission happens on the host, never via the text composer. */
export function useVoiceInput(
  scope: string | null,
  prepareTarget?: (signal: AbortSignal, bindTarget: (target: VoiceTurnTarget) => void) => Promise<VoiceTurnTarget>,
  onAccepted?: (sessionId: string) => void,
) {
  const [state, setState] = useState<VoiceInputState>('idle');
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const turnRef = useRef<Turn | null>(null);
  const scopeRef = useRef(scope);
  const acceptedRef = useRef(onAccepted);
  useLayoutEffect(() => {
    scopeRef.current = scope;
    acceptedRef.current = onAccepted;
  }, [scope,onAccepted]);

  const stopAudio = useCallback((turn: Turn) => {
    turn.stream?.getTracks().forEach((track) => {track.onended = null; track.onmute = null; track.stop();});
    if (turn.capture) {turn.capture.port.onmessage = null; turn.capture.disconnect(); turn.capture = undefined;}
    if (turn.source) {turn.source.disconnect(); turn.source = undefined;}
    if (turn.context) {
      turn.context.onstatechange = null;
      if (turn.context.state !== 'closed') void turn.context.close().catch(() => {});
      turn.context = undefined;
    }
  }, []);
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
    if (turnRef.current !== turn || receipt.clientRequestId !== turn.requestId || receipt.sessionId !== turn.target?.sessionId) return false;
    if (receipt.status === 'accepted') {
      if (turn.target) pendingReceipts.delete(turn.target.sessionId);
      const original = turn.target?.sessionId;
      dispose(turn);
      if (original) acceptedRef.current?.(original);
      return true;
    }
    if (receipt.status === 'uncertain') {
      stopAudio(turn);
      setState('uncertain');
      setError('uncertain');
      setText('');
      return true;
    }
    if (['failed', 'rejected', 'cancelled'].includes(receipt.status ?? '')) {
      if (turn.target) pendingReceipts.delete(turn.target.sessionId);
      dispose(turn, receipt.status === 'cancelled' ? undefined : receipt.code || receipt.status, receipt.status !== 'cancelled');
      return true;
    }
    return false;
  }, [dispose, stopAudio]);
  const checkReceipt = useCallback(async (turn: Turn) => {
    if (turnRef.current !== turn || turn.checking) return;
    turn.checking = true;
    clearTimeout(turn.timer);
    stopAudio(turn);
    setState('uncertain');
    setError('uncertain');
    // Do not replay start/finish or offer partial as a draft while delivery is unknown.
    try {
      for (let attempt = 0; attempt < 10 && turnRef.current === turn; attempt++) {
        try {
          const response = await api.voice.asrStatus(turn.requestId);
          if (response.ok && receiveReceipt(turn, await response.json())) return;
        } catch { /* status query alone is safe to retry */ }
        await delay(1000);
      }
    } finally { turn.checking = false; }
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
    if (!turn) {
      setText(''); setError(null);
      const pending = pendingFor(scope);
      if (scope && pending && pending.expiresAt > Date.now()) {
        const recovery: Turn = {
          requestId:pending.requestId, scope, target:{sessionId:scope, options:{}},
          abort:new AbortController(),intent:'finished',seq:0,segments:new Map(),
        };
        turnRef.current = recovery;
        void checkReceipt(recovery);
      } else if (scope && pending) pendingReceipts.delete(scope);
      return;
    }
    // Session creation may redirect this very composer from project scope to its
    // newly allocated target. Every other scope change invalidates capture.
    if (turn && scope !== turn.scope && scope !== turn.target?.sessionId) {
      if (turn.intent === 'finished') dispose(turn);
      else cancel();
      const pending = pendingFor(scope);
      if (scope && pending && pending.expiresAt > Date.now()) {
        const recovery: Turn = {
          requestId:pending.requestId, scope,target:{sessionId:scope,options:{}},
          abort:new AbortController(),intent:'finished',seq:0,segments:new Map(),
        };
        turnRef.current = recovery;
        void checkReceipt(recovery);
      }
    }
  }, [scope, cancel, dispose, checkReceipt]);
  useEffect(() => {
    const invisible = () => { if (document.visibilityState !== 'visible') cancel(); };
    const blur = () => { if (turnRef.current?.capture) cancel(); };
    const generation = getChatDraftSessionGeneration();
    const unsubscribe = subscribeToChatDrafts(() => {
      if (generation !== getChatDraftSessionGeneration()) {
        pendingReceipts.clear();
        const turn = turnRef.current;
        if (turn) dispose(turn);
      }
    });
    document.addEventListener('visibilitychange', invisible);
    window.addEventListener('blur', blur);
    window.addEventListener('pagehide', cancel);
    return () => {
      unsubscribe();
      document.removeEventListener('visibilitychange', invisible);
      window.removeEventListener('blur', blur);
      window.removeEventListener('pagehide', cancel);
      const turn = turnRef.current;
      if (turn) dispose(turn);
    };
  }, [cancel, dispose]);

  const start = useCallback(async () => {
    if (turnRef.current || !scopeRef.current || !prepareTarget) return;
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
      abort: new AbortController(), intent: 'record', seq: 0, segments: new Map(),
    };
    turnRef.current = turn;
    const live = () => turnRef.current === turn && !turn.abort.signal.aborted;
    const fail = (code: string) => {
      if (turn.intent === 'finished') void checkReceipt(turn);
      else dispose(turn, code, true);
    };
    try {
      // Resume during the original user gesture (not after a permission prompt or network turn).
      turn.context = new AudioContext();
      const resume = turn.context.resume();
      void resume.catch(() => {});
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
      const ticketResponse = await api.voice.asrTicket();
      if (!ticketResponse.ok) throw new Error(ticketResponse.status === 404 ? 'refresh' : 'ticket');
      const {ticket} = await ticketResponse.json();
      if (!live()) return;
      if (typeof ticket !== 'string' || !ticket) throw new Error('ticket');
      const protocol = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const socket = turn.socket = new WebSocket(`${protocol}//${location.host}/ws/voice`, [VOICE_PROTOCOL, `ticket.${ticket}`]);
      turn.timer = setTimeout(() => fail('timeout'), 15000);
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
                for (let i = 0; i < samples.length; i++) view.setInt16(VOICE_HEADER_BYTES + i * 2, samples[i], true);
                try {socket.send(binary);} catch {fail('connection');}
              } else if (frame.type === 'flushed' && turn.intent === 'flush') {
                if (!turn.seq) { dispose(turn, 'empty'); return; }
                turn.intent = 'finished';
                if (turn.target) {
                  pendingFor(null);
                  if (pendingReceipts.size >= 128) pendingReceipts.delete(pendingReceipts.keys().next().value!);
                  pendingReceipts.set(turn.target.sessionId, {requestId: turn.requestId, expiresAt: Date.now() + 600000,generation:getChatDraftSessionGeneration()});
                }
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
    turn.intent = 'flush';
    setState('finalizing');
    clearTimeout(turn.timer);
    turn.timer = setTimeout(() => dispose(turn, 'timeout', true), 2000);
    turn.capture.port.postMessage('flush');
  }, [cancel, dispose]);

  const toggle = useCallback(() => {
    if (state === 'idle') void start();
    else if (state === 'connecting' || state === 'recording') finish();
    else if (state === 'uncertain' && turnRef.current) void checkReceipt(turnRef.current);
  }, [state, start, finish, checkReceipt]);

  return {state, text, error, start, finish, cancel, toggle, dismiss: () => {setText(''); setError(null);}};
}
