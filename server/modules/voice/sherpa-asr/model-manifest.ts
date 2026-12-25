// Pinned from the official sherpa-onnx bilingual example. No user-supplied URLs.
export const modelId = 'sherpa-onnx-streaming-zipformer-bilingual-zh-en-2023-02-20';
export const modelRevision = '98590b7ed6443e77b714204da2757d75e1a642f4';
export const source = 'https://huggingface.co/csukuangfj/' + modelId;
export const files = [
  [
    'encoder-epoch-99-avg-1.int8.onnx',
    181895032,
    '8fa764187a261844f859d7143ebaa563af5d10adfece4c18a8f414c88cba2a9b',
  ],
  [
    'decoder-epoch-99-avg-1.int8.onnx',
    13091040,
    '1a70c593d71e53f023f5f55b0b4cfff5055abb786ee3992e5f63dc2e273cc4fa',
  ],
  [
    'joiner-epoch-99-avg-1.int8.onnx',
    3228404,
    '1ed689c5ed19dbaa725d9d191bb4822b5f4855a39e1ffd28cbc1f340d25b2ee0',
  ],
  ['tokens.txt', 56317, 'a8e0e4ec53810e433789b54a5c0134a7eaa2ffca595a6334d54c00da858841d3'],
] as const;
export const totalBytes = files.reduce((sum, entry) => sum + entry[1], 0);
