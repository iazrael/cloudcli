import { useEffect, useState } from 'react';

import { api } from '@/shared/api';
import type { AsrModelStatus } from '@/shared/types';

const MODEL_CHANGED = 'asr-model:changed';

/** Used by settings and chat to refresh the local ASR capability independently of TTS. */
export function notifyAsrModelChanged() {
  window.dispatchEvent(new Event(MODEL_CHANGED));
}

let request: Promise<AsrModelStatus | null> | null = null;
function fetchModel() {
  if (!request) {
    request = api.voice.asrModel().then(async (response) => {
      if (!response.ok) throw new Error('Model status unavailable');
      return await response.json() as AsrModelStatus;
    }).catch(() => {
      console.warn('[voice] Failed to read local model status');
      return null;
    }).finally(() => { request = null; });
  }
  return request;
}

/** Settings and the chat composer share a single in-flight model health read. */
export function useAsrModel(enabled = true, poll = false) {
  // Keep the latest host capability between health checks.
  const [model, setModel] = useState<AsrModelStatus | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let revision = 0;
    const read = async () => {
      const id = ++revision;
      if (timer) clearTimeout(timer);
      const result = await fetchModel();
      if (!active || id !== revision) return;
      // On transient poll failure after ready, keep status='ready' so active recordings are not cancelled
      // and settings does not report model corruption, while flagging error='status-unavailable' to disable new starts.
      setModel((previous) => result ?? (previous?.status === 'ready' ? { ...previous, error: 'status-unavailable' } : previous));
      // Keep the composer responsive while a model is changing, then return
      // to the low-rate health check. Settings always displays live progress.
      const transitioning = result?.status === 'downloading'
        || result?.status === 'warming'
        || result?.punctuation?.status === 'downloading'
        || result?.punctuation?.status === 'warming';
      timer = setTimeout(read, poll || transitioning ? 1000 : 10000);
    };
    void read();
    window.addEventListener(MODEL_CHANGED, read);
    window.addEventListener('focus', read);
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
      window.removeEventListener(MODEL_CHANGED, read);
      window.removeEventListener('focus', read);
    };
  }, [enabled, poll]);
  return enabled ? model : null;
}
