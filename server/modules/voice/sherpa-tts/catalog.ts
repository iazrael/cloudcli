import type { ModelSpec } from '@/shared/types.js';

/** Default Kokoro FP32 spec used by `local-tts.ts` as the initial model. */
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

const kokoroInt8: ModelSpec = {
  "id": "kokoro-int8-multi-lang-v1_1",
  "label": "Kokoro v1.1 INT8",
  "revision": "int8-1",
  "source": "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/kokoro-int8-multi-lang-v1_1.tar.bz2",
  "archive": {
    "bytes": 147082503,
    "digest": "6ea79a9e7384721688b715d0fd4075a057559ca98e82b17760ead993918c777c"
  },
  "files": [
    [
      "model.int8.onnx",
      114261456,
      "6fecfd4acbca77f759df4236dfd67b029942147cc04c033999e794d950cad467"
    ],
    [
      "voices.bin",
      53790720,
      "e64a5a581d8c2a350d848f51c3121657cd83aa07ed6109172177345874a7244c"
    ],
    [
      "tokens.txt",
      1111,
      "931ab2df2400cd65d580a22402024c2347ced8ae9ea300e545144b1aacc48e14"
    ],
    [
      "lexicon-us-en.txt",
      5956885,
      "7daaab53a181be9885b853a8582bf1838186317e5dadacbcef9c426d6fa0da14"
    ],
    [
      "lexicon-zh.txt",
      2122145,
      "b8a5355d282c26b2e6b739c79dcf9a899f92abd7af3361f4039684b384da9486"
    ],
    [
      "date-zh.fst",
      59154,
      "eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718"
    ],
    [
      "number-zh.fst",
      64482,
      "743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd"
    ],
    [
      "phone-zh.fst",
      88630,
      "1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7"
    ],
    [
      "LICENSE",
      11358,
      "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"
    ]
  ]
};

/** Matcha zh-en spec used by `local-tts.ts` and `voice.service.test.ts` for Vocos pairing and limited-English handling. */
export const matcha: ModelSpec = {
  "id": "matcha-icefall-zh-en",
  "label": "Matcha zh-en + Vocos",
  "revision": "steps3-1",
  "source": "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/matcha-icefall-zh-en.tar.bz2",
  "archive": {
    "bytes": 79033838,
    "digest": "271b804af570400d3bcdcb53bf6e53cc9f75180ee763b9f13eb5eaf2b0d086ef"
  },
  "files": [
    [
      "model-steps-3.onnx",
      75717082,
      "524286bf6cf11be74329ae1c682ac69e34d6860c2ea9fd1290319d561540b16a"
    ],
    [
      "tokens.txt",
      21146,
      "77fee8e5e5dd96b3547119e6159292c648e99e065c54c97777722e3ce710b9a4"
    ],
    [
      "lexicon.txt",
      1400278,
      "599efdcdaff4df2a123ce988c2cb90abcd59b919ef609ce36eb587d68b7ca2c0"
    ],
    [
      "date-zh.fst",
      59154,
      "eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718"
    ],
    [
      "number-zh.fst",
      64482,
      "743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd"
    ],
    [
      "phone-zh.fst",
      88630,
      "1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7"
    ],
    [
      "README.md",
      2021,
      "33b8b80010fd6dacddb0cffed0a91445d729ae9ea04ab6e922b67c59ff552552"
    ]
  ]
};

const melo: ModelSpec = {
  "id": "vits-melo-tts-zh_en",
  "label": "MeloTTS zh-en",
  "revision": "v1",
  "source": "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/vits-melo-tts-zh_en.tar.bz2",
  "archive": {
    "bytes": 167218472,
    "digest": "826530766943389dad1512371db97997f51676922039268178105d79b5db8217"
  },
  "files": [
    [
      "model.onnx",
      170429550,
      "bf30582eb1b012250a35b1a4a80e7dfbcf8485e7bb9de0d95efbbeef0e4ad86d"
    ],
    [
      "tokens.txt",
      655,
      "d18664a7e12bd7ea1022ddaf951e534e136815016c5a809d6b64156bffb4369d"
    ],
    [
      "lexicon.txt",
      6837671,
      "7236884b02435ac5d10cf69b4be40a61b45aa676b5300f0e412f185748fee528"
    ],
    [
      "date.fst",
      59154,
      "eb8aa079ae3cb81d8f4404992f39d61a0cb990947512b5b8d1e54d1f6980e718"
    ],
    [
      "number.fst",
      64482,
      "743f402181fcfebf76cc2f0546b71fa26476e626fbe4e460fb7b4c3a7a8bd5bd"
    ],
    [
      "phone.fst",
      88630,
      "1ac2b6fa56b1442320c4de7db08353bab8963a2b57f365eebcdd3a2d3562f8d7"
    ],
    [
      "LICENSE",
      1053,
      "88a50e5a02bbc2a5c2f084dc19da751aa97b1690f5fda76cd8005c8634d1ca70"
    ],
    [
      "new_heteronym.fst",
      21974,
      "ca14b2127e27baa571664e4bb791e143e7425f56a6bc29db08d74f97e6aa4e29"
    ]
  ]
};

/** Vocos vocoder spec used by `local-tts.ts` when installing or invoking Matcha. */
export const vocos: ModelSpec = {
  "id": "vocos-16khz-univ",
  "label": "Vocos 16kHz",
  "revision": "1",
  "source": "https://github.com/k2-fsa/sherpa-onnx/releases/download/vocoder-models/vocos-16khz-univ.onnx",
  "archive": {
    "bytes": 53882848,
    "digest": "b599142a1fb8ff03de3e84ac35ff537c619e56f4267a6fe894851a42844acf9e",
    "raw": true
  },
  "files": [
    [
      "vocos-16khz-univ.onnx",
      53882848,
      "b599142a1fb8ff03de3e84ac35ff537c619e56f4267a6fe894851a42844acf9e"
    ]
  ]
};

/** Ordered TTS model catalog used by `local-tts.ts` and `voice.service.test.ts`. */
export const ttsCatalog = [kokoro, kokoroInt8, matcha, melo];
/** Allowed speaker ids per model, used by `local-tts.ts` and `voice.service.test.ts`. */
export const voicesFor = (spec: ModelSpec) => spec === kokoro || spec === kokoroInt8 ? [3, 24, 58, 77] : [0];
/** Download/cache asset list per model, used by `local-tts.ts`. */
export const assetsFor = (spec: ModelSpec) => spec === matcha ? [spec, vocos] : [spec];
/** Total archive download bytes per model, used by `local-tts.ts` and `voice.service.test.ts`. */
export const downloadSize = (spec: ModelSpec) => assetsFor(spec).reduce((n,s) => n + s.archive!.bytes, 0);
