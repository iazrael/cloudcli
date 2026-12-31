import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';

import type { Message } from 'chat';

import { localAsr } from '@/modules/voice/index.js';

import { VOICE_FRAME_SAMPLES, VOICE_MAX_AUDIO_SECONDS, VOICE_SAMPLE_RATE } from '../../../shared/protocol/voice.js';

const maxPcmBytes = VOICE_SAMPLE_RATE * VOICE_MAX_AUDIO_SECONDS * 2;

async function decodeVoice(data: Buffer, mime: string): Promise<Buffer> {
  if (!data.length || data.length > 4 * 1024 * 1024) throw new Error('invalid-size');
  if (mime === 'audio/silk') {
    const silk = await import('silk-wasm');
    if (!silk.isSilk(data) || silk.getDuration(data) > VOICE_MAX_AUDIO_SECONDS * 1000) {
      throw new Error('invalid-silk');
    }
    return Buffer.from((await silk.decode(data, VOICE_SAMPLE_RATE)).data);
  }
  const format = mime === 'audio/mpeg' ? 'mp3' : 'amr';
  return new Promise((resolve, reject) => {
    const child = execFile('ffmpeg', [
      '-v', 'error', '-protocol_whitelist', 'pipe', '-f', format, '-i', 'pipe:0',
      '-vn', '-ac', '1', '-ar', String(VOICE_SAMPLE_RATE), '-f', 's16le', 'pipe:1',
    ], { encoding: 'buffer', timeout: 10000, maxBuffer: maxPcmBytes },
    (error, stdout) => error ? reject(error) : resolve(stdout));
    child.stdin?.on('error', reject).end(data);
  });
}

/**
 * Weixin transport calls this only after checking the sender and finding no platform text.
 * Consumers: `im-weixin-media.service.ts` and `im-weixin-media.test.ts`.
 */
export async function transcribeWeixinVoice(attachments: Message['attachments']): Promise<string> {
  const audio = attachments.find(item => item.type === 'audio');
  if (!audio?.fetchData || !audio.mimeType || !['audio/silk', 'audio/mpeg', 'audio/amr'].includes(audio.mimeType)) return '';
  let stage = 'download';
  try {
    const data = await audio.fetchData();
    stage = 'decode';
    const pcm = await decodeVoice(Buffer.isBuffer(data) ? data : Buffer.from(data), audio.mimeType);
    if (!pcm.length || pcm.length % 2 || pcm.length > maxPcmBytes) throw new Error('invalid-pcm');
    stage = 'recognition';
    const turn = randomUUID();
    let failed = false;
    await localAsr.open(turn, () => {}, () => { failed = true; });
    try {
      const frameBytes = VOICE_FRAME_SAMPLES * 2;
      for (let offset = 0; offset < pcm.length; offset += frameBytes) {
        if (failed) throw new Error('worker-failed');
        await localAsr.push(turn, pcm.subarray(offset, offset + frameBytes));
      }
      return await localAsr.finish(turn);
    } catch (error) {
      localAsr.cancel(turn);
      throw error;
    }
  } catch (error) {
    // Preserve adapter retries for interrupted downloads. Bad audio must not block later DMs.
    if (stage === 'download' && (error as { outcome?: string })?.outcome !== 'permanent') throw error;
    console.warn('[ImWeixinTransport] Voice skipped during', stage);
    return '';
  }
}
