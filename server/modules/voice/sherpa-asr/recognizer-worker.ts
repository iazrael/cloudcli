// Only the isolated worker loads this native addon; the server must still boot without it.
import { realpathSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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
const CJK_OR_FULLWIDTH = /[\u3400-\u9fff\uf900-\ufaff\u3000-\u303f\uff01-\uff60]/;
function joinSegments(parts: string[]): string {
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

/**
 * Strips sparse streaming-ASR sentence marks so CT-Transformer does not emit
 * doubled marks (e.g. "？？"), while preserving dots inside filenames, file
 * extensions, and version numbers (e.g. `.ts`, `v1.6.0`).
 * Consumed by `recognizer-worker` and `server/modules/voice/tests/native-worker-lifecycle.test.ts`.
 */
export function stripSparseAsrPunctuation(raw: string): string {
  return raw
    .replace(/[，。！？、；：,!?;:]+|\.(?=\s|$)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const PUNCTUATION_CHECK_STRIP = /[\s，。！？、；：,.!?;:·—–\-~…《》「」『』（）()【】[\]"“”‘’']+/g;

function punctuateSegment(
  raw: string,
  punctuator: Punctuator | null,
  send: (message: Record<string, unknown>) => void,
): string {
  if (!punctuator || !raw.trim()) return raw;
  const stripped = stripSparseAsrPunctuation(raw);
  if (!stripped) return raw;
  try {
    const result = punctuator.addPunct(stripped).trim();
    if (!result) return raw;
    // sherpa-onnx 2.0.4 CT-Transformer can silently drop trailing text after "？".
    if (
      result.replace(PUNCTUATION_CHECK_STRIP, '') !==
      stripped.replace(PUNCTUATION_CHECK_STRIP, '')
    ) {
      send({ kind: 'diagnostic', code: 'punctuation-text-mismatch' });
      return raw;
    }
    return result;
  } catch {
    send({ kind: 'diagnostic', code: 'punctuation-inference-error' });
    return raw;
  }
}

/**
 * Stateful IPC command processor for one recognizer worker instance.
 * Consumed by `recognizer-worker` and `server/modules/voice/tests/native-worker-lifecycle.test.ts`
 * to verify incremental per-segment punctuation without full-transcript re-inference on finish.
 */
export function createWorkerCommandHandler(options: {
  recognizer: Recognizer;
  punctuator: Punctuator | null;
  tailPaddingMs: number;
  /** Paraformer needs right context before endpoint reset as well as manual stop. */
  padEndpoint?: boolean;
  send: (message: Record<string, unknown>) => void;
}): (cmd: Command) => void {
  const { recognizer, punctuator, tailPaddingMs, send } = options;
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
  return (cmd: Command) => {
    const { operation, turnId, id } = cmd;
    let text = '';
    try {
      const a = active.get(turnId);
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
        const endpoint = recognizer.isEndpoint(a.stream);
        if (endpoint && options.padEndpoint) {
          a.stream.acceptWaveform({ samples: new Float32Array(16 * tailPaddingMs), sampleRate: 16000 });
          drain(a.stream);
        }
        const partial = recognizer.getResult(a.stream).text.trim();
        const emitted = endpoint && partial ? punctuateSegment(partial, punctuator, send) : partial;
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
          if (emitted) a.texts.push(emitted);
          recognizer.reset(a.stream);
          a.segment++;
          a.revision = 0;
          a.lastPartial = '';
        }
      } else if (operation === 'finish') {
        a.stream.acceptWaveform({ samples: new Float32Array(16 * tailPaddingMs), sampleRate: 16000 });
        a.stream.inputFinished();
        drain(a.stream);
        const tail = recognizer.getResult(a.stream).text.trim();
        const emittedTail = tail ? punctuateSegment(tail, punctuator, send) : '';
        if (emittedTail || a.lastPartial)
          send({
            kind: 'subtitle',
            turnId,
            event: { type: 'segmentFinal', segment: a.segment, revision: ++a.revision, text: emittedTail },
          });
        text = joinSegments([...a.texts, emittedTail]);
        active.delete(turnId);
      } else throw new Error('unknown-command');
      send({ kind: 'ack', turnId, id, text });
    } catch {
      active.delete(turnId);
      send({ kind: 'error', turnId, id });
    }
  };
}

function isDirectWorkerEntry(): boolean {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isDirectWorkerEntry()) {
  const modelDir = process.argv[2],
    generation = process.argv[3];
  if (!process.send || !modelDir || !generation) throw new Error('internal-worker');
  const send = (message: Record<string, unknown>) => {
    if (process.connected) process.send?.({ ...message, generation });
  };
  try {
    send({ kind: 'phase', phase: 'addon-load' });
    const { OnlineRecognizer, OfflinePunctuation } = createRequire(import.meta.url)('sherpa-onnx-node') as {
      OnlineRecognizer: new (config: unknown) => Recognizer;
      OfflinePunctuation: new (config: unknown) => Punctuator;
    };
    const spec = process.argv[4] ? findModel(process.argv[4]) : defaultModel;
    if (!spec) throw new Error('unknown-model');
    const fileFor = (role: 'encoder' | 'decoder' | 'joiner' | 'tokens') => {
      const file = spec.files.find(([name]) => name === 'tokens.txt' ? role === 'tokens' : name.startsWith(role) && name.endsWith('.onnx'));
      if (!file) throw new Error('invalid-model');
      return path.join(modelDir, file[0]);
    };
    const encoder = fileFor('encoder'), decoder = fileFor('decoder');
    const network = spec.architecture === 'paraformer'
      ? { paraformer: { encoder, decoder } }
      : { transducer: { encoder, decoder, joiner: fileFor('joiner') } };
    send({ kind: 'phase', phase: 'model-init' });
    const recognizer = new OnlineRecognizer({
      featConfig: { sampleRate: 16000, featureDim: 80 },
      modelConfig: {
        ...network,
        tokens: fileFor('tokens'),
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
    process.on('disconnect', () => process.exit(0));
    process.on(
      'message',
      createWorkerCommandHandler({
        recognizer,
        punctuator,
        tailPaddingMs: spec.tailPaddingMs ?? 500,
        padEndpoint: spec.architecture === 'paraformer',
        send,
      }),
    );
    send({ kind: 'ready' });
  } catch {
    // Keep the channel alive long enough to deliver the stage; never send the exception.
    process.send({ kind: 'startup-error', generation }, () => process.exit(1));
  }
}
