import { useState } from 'react';

import type { VoiceConfig } from '@/shared/voiceConfig';
import {
  readVoiceConfig,
  VOICE_CONFIG_DEFAULTS,
  VOICE_CONFIG_STORAGE_KEY,
  VOICE_CONFIG_SYNC_EVENT,
} from '@/shared/voiceConfig';

export function useVoiceConfig() {
  const [config, setConfig] = useState<VoiceConfig>(() =>
    typeof window === 'undefined' ? { ...VOICE_CONFIG_DEFAULTS } : readVoiceConfig(),
  );

  const update = (patch: Partial<VoiceConfig>) => {
    setConfig((prev) => {
      const next = { ...prev, ...patch };
      try {
        localStorage.setItem(VOICE_CONFIG_STORAGE_KEY, JSON.stringify(next));
        window.dispatchEvent(new Event(VOICE_CONFIG_SYNC_EVENT));
      } catch {
        /* ignore persistence errors */
      }
      return next;
    });
  };

  return { config, update };
}
