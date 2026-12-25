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
      if (!response.ok) return null;
      return await response.json() as AsrModelStatus;
    }).catch(() => null).finally(() => { request = null; });
  }
  return request;
}

/** Settings and the chat composer share a single in-flight model health read. */
export function useAsrModel(enabled = true, poll = false) {
  const [model, setModel] = useState<AsrModelStatus | null>(null);
  useEffect(() => {
    if (!enabled) { setModel(null); return; }
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let revision = 0;
    const read = async () => {
      const id = ++revision;
      if (timer) clearTimeout(timer);
      const result = await fetchModel();
      if (!active || id !== revision) return;
      setModel(result);
      // Settings polls progress; composer also observes cross-tab changes.
      timer = setTimeout(read, poll ? 1000 : 10000);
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
  return model;
}
