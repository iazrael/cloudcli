import type { ModelSpec } from '@/shared/types.js';

/** Fixed source and independent SHA-256 pins for the local Mandarin/English report voice. */
export const kokoro: ModelSpec = {
  id: 'kokoro-multi-lang-v1_1',
  label: 'Kokoro v1.1 FP32',
  revision: 'fp32-1',
  source: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-multi-lang-v1_1.tar.bz2',
  archive: { bytes: 364828737, digest: '6875844c082121da6e448dcb1e7f22f579042589e48611907a7d4913e88bed62' },
  files: [
    ['model.onnx', 325561476, '99db0bc8fd0c5033d249fe922db16768b71b4a6b26cfd93d206fbf66c76efb5f'],
    ['voices.bin', 53790720, 'e64a5a581d8c2a350d848f51c3121657cd83aa07ed6109172177345874a7244c'],
    ['tokens.txt', 1111, '931ab2df2400cd65d580a22402024c2347ced8ae9ea300e545144b1aacc48e14'],
    ['lexicon-us-en.txt', 5956885, '7daaab53a181be9885b853a8582bf1838186317e5dadacbcef9c426d6fa0da14'],
    ['lexicon-zh.txt', 2122145, 'b8a5355d282c26b2e6b739c79dcf9a899f92abd7af3361f4039684b384da9486'],
    ['date-zh.fst', 59154, 'eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718'],
    ['number-zh.fst', 64482, '743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd'],
    ['phone-zh.fst', 88630, '1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7'],
    ['LICENSE', 11358, 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30'],
  ],
};
