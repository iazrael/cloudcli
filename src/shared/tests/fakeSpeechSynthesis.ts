import { vi } from 'vitest';

import {voicePlayer} from '@/shared/localSpeechPlayer';
export type HeardUtterance={text:string};
/** Capture inputs at the real shared playback boundary, not the removed browser TTS API. */
export const installFakeSpeechSynthesis=():HeardUtterance[]=>{
 const heard:HeardUtterance[]=[];vi.spyOn(voicePlayer,'read').mockImplementation(async text=>{heard.push({text});return true;});
 return heard;
};
/**
 * Installs a stand-in for the browser's Web Locks API, which jsdom does not have.
 * Like the browser's lock manager it is shared by every copy of a module, so two
 * module copies behave like two tabs of one browser. Returns its removal.
 */
export const installFakeLocks = (): (() => void) => {
  const held = new Set<string>();
  const locks = {
    request: async (name: string, _options: { ifAvailable?: boolean }, callback: (lock: { name: string } | null) => unknown) => {
      if (held.has(name)) {
        return callback(null);
      }
      held.add(name);
      try {
        return await callback({ name });
      } finally {
        held.delete(name);
      }
    },
  };

  Object.defineProperty(navigator, 'locks', { value: locks, configurable: true });
  return () => {
    delete (navigator as { locks?: unknown }).locks;
  };
};
