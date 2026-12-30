/** Browser/host-only streaming voice protocol; the audio stream never enters chat history. */
export const VOICE_PROTOCOL = 'cloudcli-voice-v1';
export const VOICE_VERSION = 1;
export const VOICE_SAMPLE_RATE = 16_000;
export const VOICE_FRAME_SAMPLES = 640;
export const VOICE_HEADER_BYTES = 8;
export const VOICE_MAX_AUDIO_SECONDS = 90;
export const VOICE_TICKET_TTL_MS = 30_000;
/** Hard byte cap for one voice text frame, sized for a finish frame whose draft may carry
 * up to VOICE_MAX_DRAFT_CHARS characters: CJK costs 3 UTF-8 bytes per char and JSON
 * escaping can multiply control characters (e.g. a newline becomes `\n`) up to 6 bytes. */
export const VOICE_MAX_TEXT_FRAME_BYTES = 256 * 1024;
/** Character cap for the pre-voice draft merged into a dictated turn; matches the plain
 * message length limit that the composed content is validated against on submission. */
export const VOICE_MAX_DRAFT_CHARS = 32_768;

export type VoiceReceiptStatus =
  | 'active' | 'finalizing' | 'submitting' | 'accepted'
  | 'rejected' | 'cancelled' | 'failed' | 'uncertain';

export type VoiceReceipt = {
  type: 'receipt';
  turnId: string;
  clientRequestId: string;
  sessionId: string;
  status: VoiceReceiptStatus;
  runId?: string;
  code?: string;
};

export type VoiceSubtitle = {
  type: 'partial' | 'segmentFinal';
  segment: number;
  revision: number;
  text: string;
};

export type VoiceServerMessage =
  | VoiceReceipt
  | (VoiceSubtitle & { turnId: string })
  /** `supportsDraft` tells the client the host merges a finish-frame draft into the
   * submitted message; older hosts omit it, and those turns must not send a draft. */
  | { type: 'ready'; turnId: string; codec: 'pcm_s16le'; rate: 16000; channels: 1; supportsDraft?: true }
  | { type: 'error'; code: string };

const CJK_OR_FULLWIDTH = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff01-\uff60]/;
/** Keep the live preview and worker result identical at language boundaries. */
export function joinVoiceSegments(parts: readonly string[]): string {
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
