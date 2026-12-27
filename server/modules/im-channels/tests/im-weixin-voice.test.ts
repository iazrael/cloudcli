import assert from 'node:assert/strict';
import test from 'node:test';

import { encode } from 'silk-wasm';

import { localAsr } from '@/modules/voice/index.js';

import { transcribeWeixinVoice } from '../im-weixin-voice.service.js';

test('Weixin SILK feeds 16 kHz PCM frames to the shared recognizer', async t => {
  const silk = await encode(Buffer.alloc(3200), 16000);
  const open = t.mock.method(localAsr, 'open', async () => {});
  const frames: number[] = [];
  t.mock.method(localAsr, 'push', async (_turn: string, data: Buffer) => { frames.push(data.length); });
  t.mock.method(localAsr, 'finish', async () => '你好');
  const text = await transcribeWeixinVoice([{
    type: 'audio', mimeType: 'audio/silk', fetchData: async () => Buffer.from(silk.data),
  }]);
  assert.equal(text, '你好');
  assert.equal(open.mock.callCount(), 1);
  assert.deepEqual(frames, [1280, 1280, 640]);
});

test('Weixin ignores files and corrupt audio, and propagates temporary download errors', async t => {
  const open = t.mock.method(localAsr, 'open', async () => {});
  const fetchData = t.mock.fn(async () => Buffer.from('bad'));
  assert.equal(await transcribeWeixinVoice([{ type: 'file', fetchData }]), '');
  assert.equal(fetchData.mock.callCount(), 0);
  assert.equal(await transcribeWeixinVoice([{ type: 'audio', mimeType: 'audio/silk', fetchData }]), '');
  assert.equal(open.mock.callCount(), 0);
  await assert.rejects(transcribeWeixinVoice([{
    type: 'audio', mimeType: 'audio/silk', fetchData: async () => { throw new Error('offline'); },
  }]), /offline/);
});
