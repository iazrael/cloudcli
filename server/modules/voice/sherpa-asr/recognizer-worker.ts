// Only the isolated worker loads this native addon; the server must still boot without it.
import { createRequire } from 'node:module';
import path from 'node:path';

import { defaultModel, findModel } from './model-manifest.js';

type Stream = {
  acceptWaveform(input: { samples: Float32Array; sampleRate: number }): void;
  inputFinished(): void;
};
type Recognizer = {
  createStream(): Stream;
  isReady(stream: Stream): boolean;
  decode(stream: Stream): void;
  isEndpoint(stream: Stream): boolean;
  reset(stream: Stream): void;
  getResult(stream: Stream): { text: string };
};
type Punctuator = {
  addPunct(text: string): string;
};
type Command = {
  operation: 'open' | 'audio' | 'finish' | 'cancel';
  id: number;
  turnId: string;
  pcm?: Buffer;
};
const modelDir = process.argv[2],
  generation = process.argv[3];
if (!process.send || !modelDir || !generation) throw new Error('internal-worker');
function send(message: Record<string, unknown>) {
  if (process.connected) process.send?.({ ...message, generation });
}
function startWorker() {
  send({ kind: 'phase', phase: 'addon-load' });
  const { OnlineRecognizer, OfflinePunctuation } = createRequire(import.meta.url)('sherpa-onnx-node') as {
    OnlineRecognizer: new (config: unknown) => Recognizer;
    OfflinePunctuation: new (config: unknown) => Punctuator;
  };
  const spec = process.argv[4] ? findModel(process.argv[4]) : defaultModel;
  if (!spec) throw new Error('unknown-model');
  const [encoder, decoder, joiner, tokens] = spec.files.map(([name]) => path.join(modelDir, name));
  send({ kind: 'phase', phase: 'model-init' });
  const recognizer = new OnlineRecognizer({
    featConfig: { sampleRate: 16000, featureDim: 80 },
    modelConfig: {
      transducer: { encoder, decoder, joiner },
      tokens,
      numThreads: 2,
      provider: 'cpu',
      debug: 0,
    },
    decodingMethod: 'greedy_search',
    enableEndpoint: 1,
  });
  const punctModelPath = process.argv[5];
  const punctuator = punctModelPath
    ? new OfflinePunctuation({
        model: { ctTransformer: punctModelPath, numThreads: 1, provider: 'cpu', debug: 0 },
      })
    : null;
  function punctuate(raw: string): string {
    if (!punctuator || !raw.trim()) return raw;
    // Strip sparse ASR punctuation first so ct-transformer does not emit doubled marks like "？？".
    const stripped = raw.replace(/[，。！？、,.!?]+/g, ' ').replace(/\s+/g, ' ').trim();
    if (!stripped) return raw;
    try {
      return punctuator.addPunct(stripped).trim() || raw;
    } catch {
      return raw;
    }
  }
  type Active = {
    stream: Stream;
    texts: string[];
    segment: number;
    revision: number;
    lastPartial: string;
  };
  const active = new Map<string, Active>();
  function drain(stream: Stream) {
    while (recognizer.isReady(stream)) recognizer.decode(stream);
  }
  process.on('disconnect', () => process.exit(0));
  process.on('message', (cmd: Command) => {
    const { operation, turnId, id } = cmd;
    let text = '';
    try {
      let a = active.get(turnId);
      if (operation === 'open') {
        if (a || active.size >= 2) throw new Error('busy');
        active.set(turnId, {
          stream: recognizer.createStream(),
          texts: [],
          segment: 0,
          revision: 0,
          lastPartial: '',
        });
      } else if (operation === 'cancel') {
        active.delete(turnId);
      } else if (!a) {
        throw new Error('unknown-turn');
      } else if (operation === 'audio') {
        const data = cmd.pcm;
        if (!Buffer.isBuffer(data) || !data.length || data.length > 1280 || data.length % 2 !== 0)
          throw new Error('bad-frame');
        const samples = new Float32Array(data.length / 2);
        for (let i = 0; i < samples.length; i++) samples[i] = data.readInt16LE(i * 2) / 32768;
        a.stream.acceptWaveform({ samples, sampleRate: 16000 });
        drain(a.stream);
        const partial = recognizer.getResult(a.stream).text.trim();
        const endpoint = recognizer.isEndpoint(a.stream);
        const emitted = endpoint && partial ? punctuate(partial) : partial;
        if (emitted !== a.lastPartial || (endpoint && emitted)) {
          send({
            kind: 'subtitle',
            turnId,
            event: {
              type: endpoint ? 'segmentFinal' : 'partial',
              segment: a.segment,
              revision: ++a.revision,
              text: emitted,
            },
          });
          a.lastPartial = emitted;
        }
        if (endpoint) {
          if (partial) a.texts.push(partial);
          recognizer.reset(a.stream);
          a.segment++;
          a.revision = 0;
          a.lastPartial = '';
        }
      } else if (operation === 'finish') {
        a.stream.acceptWaveform({ samples: new Float32Array(16 * (spec.tailPaddingMs ?? 500)), sampleRate: 16000 });
        a.stream.inputFinished();
        drain(a.stream);
        const tail = recognizer.getResult(a.stream).text.trim();
        const emittedTail = tail ? punctuate(tail) : tail;
        if (emittedTail || a.lastPartial)
          send({
            kind: 'subtitle',
            turnId,
            event: { type: 'segmentFinal', segment: a.segment, revision: ++a.revision, text: emittedTail },
          });
        const joined = [...a.texts, tail].filter(Boolean).join(' ');
        text = punctuator ? punctuate(joined) : joined;
        active.delete(turnId);
      } else throw new Error('unknown-command');
      send({ kind: 'ack', turnId, id, text });
    } catch {
      active.delete(turnId);
      send({ kind: 'error', turnId, id });
    }
  });
  send({ kind: 'ready' });
}
try {
  startWorker();
} catch {
  // Keep the channel alive long enough to deliver the stage; never send the exception.
  process.send({ kind: 'startup-error', generation }, () => process.exit(1));
}
