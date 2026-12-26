/** Browser/host-only streaming voice protocol; the audio stream never enters chat history. */
export const VOICE_PROTOCOL = 'cloudcli-voice-v1';
export const VOICE_VERSION = 1;
export const VOICE_SAMPLE_RATE = 16_000;
export const VOICE_FRAME_SAMPLES = 640;
export const VOICE_HEADER_BYTES = 8;
export const VOICE_MAX_AUDIO_SECONDS = 90;
export const VOICE_TICKET_TTL_MS = 30_000;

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
  | { type: 'ready'; turnId: string; codec: 'pcm_s16le'; rate: 16000; channels: 1 }
  | { type: 'error'; code: string };
