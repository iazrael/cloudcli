import type { ModelSpec } from '@/shared/types.js';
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

const original: ModelSpec = { id: modelId, label: 'Zipformer', revision: modelRevision, source, files };
const x160: ModelSpec = {
  id: 'sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05',
  label: 'X-ASR 160ms',
  revision: '2026-06-05',
  source: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-x-asr-160ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05.tar.bz2',
  tailPaddingMs: 1000,
  archive: { bytes: 133898007, digest: '8a6fca056e1a342546edd78be4d50274e2c01898e7b8ae8fc336f6410319c399' },
  files: [
    ['encoder.int8.onnx', 155278641, '68633dced8b8891be5b9309496cd939bbeba9188f1c1774957196f11a491aa25'],
    ['decoder.onnx', 11309084, 'a1cbc9eac2d5e3fb6617a218c67ad6daaa7f4e0fd225f08b2c22ab0413c8c257'],
    ['joiner.int8.onnx', 2581422, 'aedb7fa697b2ab43f20499826fff7c997eea7d67db77be97769aeeeb726e63b3'],
    ['tokens.txt', 58806, 'b818a60878b9aae978cbb8ad594acbd403d76d1af2e31ef4197c84e2dbdba27c'],
  ],
};
const x480: ModelSpec = {
  ...x160,
  id: 'sherpa-onnx-x-asr-480ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05',
  label: 'X-ASR 480ms',
  source: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/sherpa-onnx-x-asr-480ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05.tar.bz2',
  archive: { bytes: 133895136, digest: 'fa5f63d618e5a01526e275a358bb7772e403f84808a4769fba52cffd8160bf74' },
  files: [
    ['encoder.int8.onnx', 155278641, '908596dcc137a73b95be908ca55e88caa1b3dbbe8027c171615f4b0609c5eb1e'],
    ...x160.files.slice(1),
  ],
};
/** Optional pinned bilingual punctuation restoration model (ct-transformer int8). */
export const punctuationModel: ModelSpec = {
  id: 'sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8',
  label: 'CT-Transformer',
  revision: '2024-04-12',
  source: 'https://github.com/k2-fsa/sherpa-onnx/releases/download/punctuation-models/sherpa-onnx-punct-ct-transformer-zh-en-vocab272727-2024-04-12-int8.tar.bz2',
  archive: { bytes: 64717756, digest: 'c0d5aa5f8eeb686032345e180bedf39319dc2e0556781c6264bcadba8328a6e1' },
  files: [
    ['model.int8.onnx', 75519198, '65a3fb9f5ad7bfb96bf69e0dc4481df97f6ee60513c1d94ce981ba6effd524b1'],
  ],
};
/** All models are pinned; only this list may be selected by an authenticated owner. */
export const catalog: readonly ModelSpec[] = [original, x160, x480];
/** Internal default; the existing revision-only cache/marker remains valid. */
export const defaultModel = original;
/** Installed file and compressed transfer sizes differ for official release archives. */
export function modelBytes(spec: ModelSpec) { return spec.files.reduce((sum, entry) => sum + entry[1], 0); }
/** Stable, collision-free local cache name; original cache must not be moved. */
export function cacheName(spec: ModelSpec) { return spec === original ? spec.revision : spec.id + '-' + spec.revision; }
/** Resolve only exact built-in IDs; no user-supplied path is used. */
export function findModel(id: string) { return catalog.find(spec => spec.id === id); }
