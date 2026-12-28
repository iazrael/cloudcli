import { expect, it, vi } from 'vitest';
vi.mock('@/shared/api',()=>({voiceConfigSignature:()=> 'test',synthesizeVoice:()=>Promise.resolve(Response.json({error:'unsupported-text'},{status:400}))}));
vi.mock('@/shared/utils',()=>({isVoiceCaptureActive:()=>false}));
import { voiceId,voicePlayer } from '@/shared/localSpeechPlayer';
it('preserves the unsupported-text code for localized manual and automatic notices',async()=>{
  const text='test';
  expect(await voicePlayer.read(text)).toBe(false);
  expect(voicePlayer.getSnapshot(voiceId(text)).error).toBe('unsupported-text');
});
