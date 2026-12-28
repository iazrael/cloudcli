import { synthesizeVoice, voiceConfigSignature } from '@/shared/api';
import type { VoiceSnapshot } from '@/shared/types';
import { isVoiceCaptureActive } from '@/shared/utils';

const IDLE: VoiceSnapshot = { state: 'idle', error: null };
/** Exact identity avoids short-hash collisions between transcripts. Nothing persists to disk. */
export const voiceId = (content: string, signature = voiceConfigSignature()) =>
  JSON.stringify([signature, content]);
/** Read link labels rather than URLs. Never silently truncate a long message. */
export function speechSegments(input: string): string[] {
  if (Array.from(input).length > 16000) throw Error('Message too long for read-aloud');
  const text = input
    .replace(/```[\s\S]*?(?:```|$)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/[#*~`>]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const chunks: string[] = [];
  let current = '';
  for (const char of text) {
    current += char;
    if (Array.from(current).length >= 140 || /[。！？!?；]/.test(char)) {
      if (current.trim()) chunks.push(current.trim());
      current = '';
    }
  }
  if (current.trim()) chunks.push(current.trim());
  if (!chunks.length) throw Error('No readable text');
  return chunks;
}
class LocalSpeechPlayer {
  private audio?: HTMLAudioElement;
  private current = '';
  private snapshot: VoiceSnapshot = IDLE;
  private controller?: AbortController;
  private listeners = new Set<() => void>();
  getSnapshot(id: string) {
    return id === this.current ? this.snapshot : IDLE;
  }
  get busy() {
    return this.snapshot.state !== 'idle';
  }
  subscribe(fn: () => void) {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  }
  private emit(state: VoiceSnapshot) {
    this.snapshot = state;
    for (const notify of this.listeners) notify();
  }
  private element() {
    return (this.audio ??= new Audio());
  }
  private unlocked = false;
  async unlock(): Promise<boolean> {
    if (isVoiceCaptureActive()) return false;
    if (this.unlocked) return true;
    const el = this.element();
    if (this.busy) return false;
    // iOS requires an actual playable source and a trusted gesture on the same element.
    el.src =
      'data:audio/wav;base64,UklGRkwAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YSgAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICA';
    try {
      await el.play();
      this.unlocked = true;
      return true;
    } catch {
      return false;
    }
  }
  stop() {
    this.controller?.abort();
    this.controller = undefined;
    this.audio?.pause();
    this.current = '';
    this.emit(IDLE);
  }
  stopIfCurrent(key: string) {
    if (this.current === key) this.stop();
  }
  toggle(text: string) {
    const key = voiceId(text);
    if (this.current === key && this.busy) {
      this.stop();
      return;
    }
    void this.read(text);
  }
  async read(text: string, onPlaying?: () => void): Promise<boolean> {
    return this.run(
      voiceId(text),
      () => speechSegments(text).map((part) => (signal: AbortSignal) => synthesizeVoice(part, signal)),
      onPlaying,
    );
  }
  async playReceipt(id: string, fetchAudio: (signal: AbortSignal) => Promise<Response>, onPlaying: () => void) {
    if (this.busy) return false;
    return this.run(id, () => [fetchAudio], onPlaying);
  }
  private async run(
    key: string,
    sources: () => Array<(signal: AbortSignal) => Promise<Response>>,
    onPlaying?: () => void,
  ) {
    if (isVoiceCaptureActive()) return false;
    if (this.controller) this.stop();
    this.current = key;
    const ctl = new AbortController();
    this.controller = ctl;
    try {
      for (const fetchAudio of sources()) {
        this.emit({ state: 'loading', error: null });
        const res = await fetchAudio(ctl.signal);
        if (!res.ok) {
          const body=await res.json().catch(()=>null);
          throw Error(body?.error==='unsupported-text'?'Selected voice model does not support this text. Choose Kokoro for English.':'Read-aloud unavailable (' + res.status + ')');
        }
        const blob = await res.blob();
        ctl.signal.throwIfAborted();
        if (isVoiceCaptureActive()) return false;
        const el = this.element(),
          url = URL.createObjectURL(blob);
        try {
          await new Promise<void>((resolve, reject) => {
            const clean = () => {
              el.removeEventListener('ended', end);
              el.removeEventListener('error', error);
              el.removeEventListener('playing', playing);
              ctl.signal.removeEventListener('abort', error);
            };
            const end = () => {
              clean();
              resolve();
            };
            const error = () => {
              clean();
              reject(Error('Playback stopped'));
            };
            const playing = () => {
              if (!ctl.signal.aborted) {
                this.unlocked = true;
                this.emit({ state: 'playing', error: null });
                onPlaying?.();
              }
            };
            el.addEventListener('playing', playing, { once: true });
            el.addEventListener('ended', end, { once: true });
            el.addEventListener('error', error, { once: true });
            ctl.signal.addEventListener('abort', error, { once: true });
            el.src = url;
            el.load();
            void el.play().catch(error);
          });
        } finally {
          URL.revokeObjectURL(url);
        }
      }
      if (!ctl.signal.aborted) this.emit(IDLE);
      return !ctl.signal.aborted;
    } catch (e) {
      if (!ctl.signal.aborted)
        this.emit({ state: 'idle', error: e instanceof Error ? e.message : 'Read-aloud failed' });
      return false;
    } finally {
      if (this.controller === ctl) this.controller = undefined;
    }
  }
}
/** One playback lane across chats, previews, reports and notification names. Recording always wins. */
export const voicePlayer = new LocalSpeechPlayer();
if (typeof window !== 'undefined')
  window.addEventListener('voice-capture:change', () => {
    if (isVoiceCaptureActive()) voicePlayer.stop();
  });
