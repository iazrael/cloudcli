import { createRequire } from 'node:module';
import path from 'node:path';
import { pronunciationFor } from './pronunciation.js';

// Isolated native worker; the server supplies only one verified model directory.
// Audio travels through private IPC, never disk, and process exit cancels a generation.
const dir = process.argv[2];
const native = createRequire(import.meta.url)('sherpa-onnx-node');
const file = (name: string) => path.join(dir, name);
const id=process.argv[3];
const isMatcha=id==='matcha-icefall-zh-en',isMelo=id==='vits-melo-tts-zh_en';
const model = isMatcha ? {matcha:{acousticModel:file('model-steps-3.onnx'),vocoder:path.join(process.argv[4],'vocos-16khz-univ.onnx'),tokens:file('tokens.txt'),lexicon:file('lexicon.txt')}} :
  isMelo ? {vits:{model:file('model.onnx'),tokens:file('tokens.txt'),lexicon:file('lexicon.txt')}} :
  {kokoro:{model:file(id==='kokoro-int8-multi-lang-v1_1'?'model.int8.onnx':'model.onnx'), voices:file('voices.bin'),tokens:file('tokens.txt'),lexicon:['lexicon-us-en.txt','lexicon-zh.txt'].map(file).join(',')}};
const engine = new native.OfflineTts({
  model:{...model,numThreads:4,provider:'cpu',debug:false},maxNumSentences:1,
  ruleFsts:(isMelo?['phone.fst','date.fst','number.fst']:['phone-zh.fst','date-zh.fst','number-zh.fst']).map(file).join(','),
});
process.on('disconnect', () => process.exit(0));
process.on('message', (job: { text: string; sid: number }) => {
  try {
    const { samples, sampleRate } = engine.generate({
      text: pronunciationFor(job.text, isMatcha, isMelo),
      generationConfig: new native.GenerationConfig({ sid: job.sid, speed: 1, silenceScale: 0.25 }),
    });
    if (![16000,24000,44100].includes(sampleRate) || !samples.length || samples.length > sampleRate * 120) throw new Error();
    const n = samples.length * 2;
    const wave = Buffer.allocUnsafe(44 + n);
    wave.write('RIFF', 0);
    wave.writeUInt32LE(36 + n, 4);
    wave.write('WAVEfmt ', 8);
    wave.writeUInt32LE(16, 16);
    wave.writeUInt16LE(1, 20);
    wave.writeUInt16LE(1, 22);
    wave.writeUInt32LE(sampleRate, 24);
    wave.writeUInt32LE(sampleRate * 2, 28);
    wave.writeUInt16LE(2, 32);
    wave.writeUInt16LE(16, 34);
    wave.write('data', 36);
    wave.writeUInt32LE(n, 40);
    for (let i = 0; i < samples.length; i++)
      wave.writeInt16LE(Math.round(Math.max(-1, Math.min(1, samples[i])) * 32767), 44 + i * 2);
    process.send?.(wave);
  } catch (e) {
    process.send?.({ error: e instanceof Error && e.message==='unsupported-text' ? 'unsupported-text' : 'synthesis-failed' });
  }
});
