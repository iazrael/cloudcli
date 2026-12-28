import { createRequire } from 'node:module';
import path from 'node:path';
import { kokoroPronunciation } from './pronunciation.js';

// Isolated native worker; the server supplies only one verified model directory.
// Audio travels through private IPC, never disk, and process exit cancels a generation.
const dir = process.argv[2];
const native = createRequire(import.meta.url)('sherpa-onnx-node');
const file = (name: string) => path.join(dir, name);
const engine = new native.OfflineTts({
  model: {
    kokoro: {
      model: file('model.onnx'),
      voices: file('voices.bin'),
      tokens: file('tokens.txt'),
      lexicon: ['lexicon-us-en.txt', 'lexicon-zh.txt'].map(file).join(','),
    },
    numThreads: 4,
    provider: 'cpu',
    debug: false,
  },
  maxNumSentences: 1,
  ruleFsts: ['phone-zh.fst', 'date-zh.fst', 'number-zh.fst'].map(file).join(','),
});
process.on('disconnect', () => process.exit(0));
process.on('message', (job: { text: string; sid: number }) => {
  try {
    const { samples, sampleRate } = engine.generate({
      text: kokoroPronunciation(job.text),
      generationConfig: new native.GenerationConfig({ sid: job.sid, speed: 1, silenceScale: 0.25 }),
    });
    if (sampleRate !== 24000 || !samples.length || samples.length > sampleRate * 120) throw new Error();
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
  } catch {
    process.send?.({ error: 'synthesis-failed' });
  }
});
