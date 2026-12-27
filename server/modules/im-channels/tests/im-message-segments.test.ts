import assert from 'node:assert/strict';
import test from 'node:test';

import { splitReadableMessage } from '../im-message-segments.js';

const limits = { min: 200, target: 300, max: 500 };

test('reader respects paragraph, sentence, list and code boundaries', () => {
  const paragraph = '字'.repeat(240);
  const sentence = paragraph + '。';
  const block = '```ts\n' + 'const a = 1;\n'.repeat(30) + '```';
  assert.deepEqual(splitReadableMessage(sentence.repeat(3), limits), [sentence,sentence,sentence]);
  assert.deepEqual(splitReadableMessage([paragraph,paragraph,block].join('\n\n'), limits), [paragraph,paragraph,block]);
  assert.deepEqual(splitReadableMessage('- '+paragraph+'\n- '+paragraph, limits), ['- '+paragraph,'- '+paragraph]);
  assert.deepEqual(splitReadableMessage('短消息', limits), ['短消息']);
});

test('configurable hard bounds preserve emoji and handle invalid limits', () => {
  const icon = '👩🏽‍💻';
  assert.deepEqual(splitReadableMessage(icon.repeat(7), {min:2,target:3,max:4}), [icon.repeat(3),icon.repeat(4)]);
  assert.deepEqual(splitReadableMessage('字'.repeat(501), limits).map(x=>x.length), [251,250]);
  assert.deepEqual(splitReadableMessage('字'.repeat(499)+'。尾', limits).map(x=>x.length), [251,250]);
  assert.deepEqual(splitReadableMessage('  ', limits), []);
  assert.throws(() => splitReadableMessage('x', {...limits,max:1}), RangeError);
});
