export type VoiceConfig = { sid: number; auto: boolean };
export const VOICE_CONFIG_STORAGE_KEY = 'cloudcli.local-tts.v1';
export const VOICE_CONFIG_SYNC_EVENT = 'voice-config:sync';
export const VOICE_CONFIG_DEFAULTS: VoiceConfig = { sid: 3, auto: false };
/** Local speaker preferences only: former service URLs and secrets are never read or forwarded. */
export function readVoiceConfig(): VoiceConfig {
  try {
    localStorage.removeItem('voiceConfig');
    const value = JSON.parse(localStorage.getItem(VOICE_CONFIG_STORAGE_KEY) || '{}');
    return { sid: [3, 24, 58, 77].includes(value?.sid) ? value.sid : 3, auto: value?.auto === true };
  } catch {
    return { ...VOICE_CONFIG_DEFAULTS };
  }
}
