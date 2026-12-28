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

test('a Markdown heading starts its own message instead of trailing the previous one', () => {
  const intro = '前'.repeat(70) + '。';
  const chapter = (title: string, body: string) => `## ${title}\n\n${body}。`;
  const text = [intro, chapter('一、甲', '甲'.repeat(210)), chapter('二、乙', '乙'.repeat(210))].join('\n\n');
  // The boundary just after that second title is even closer to the target,
  // yet it must lose: rank outranks distance.
  assert.deepEqual(splitReadableMessage(text, limits), [intro + '\n\n' + chapter('一、甲', '甲'.repeat(210)), chapter('二、乙', '乙'.repeat(210))]);
});

test('a standalone bold line counts as a heading too', () => {
  const text = '前'.repeat(260) + '。' + '\n\n**一、甲**\n\n' + '甲'.repeat(250) + '。';
  assert.deepEqual(splitReadableMessage(text, limits), ['前'.repeat(260) + '。', '**一、甲**\n\n' + '甲'.repeat(250) + '。']);
});

test('headings are still found after the markup renderer strips them', () => {
  const render = (source: string) => source.replace(/^## /gmu, '');
  const text = '前'.repeat(260) + '。' + '\n\n## 一、甲\n\n' + '甲'.repeat(250) + '。';
  assert.deepEqual(splitReadableMessage(text, limits, render), ['前'.repeat(260) + '。', '一、甲\n\n' + '甲'.repeat(250) + '。']);
});

test('a message may not end on a heading even when other boundaries are missing', () => {
  const parts = splitReadableMessage('## 甲\n\n' + '甲'.repeat(8) + '\n\n' + '乙'.repeat(20), {min:6,target:10,max:14});
  assert.ok(parts.some(part => part.startsWith('## 甲')));
  assert.ok(parts.every(part => !part.trimEnd().endsWith('## 甲')));
});

test('heading marks inside fenced code stay plain text', () => {
  // The split still lands on the newline after “# h” (plain newline ranks beat
  // everything else inside code), and each message keeps one balanced block.
  const parts = splitReadableMessage('```md\n' + 'a'.repeat(289) + '\n# h\n' + 'b'.repeat(289) + '\n```', limits);
  assert.deepEqual(parts, [
    '```md\n' + 'a'.repeat(289) + '\n# h\n```',
    '```md\n' + 'b'.repeat(289) + '\n```',
  ]);
});

test('long fenced code splits into balanced re-fenced messages', () => {
  const lines = Array.from({ length: 120 }, (_, i) => `const line_${i} = "${'x'.repeat(35)}";`);
  const parts = splitReadableMessage('```ts\n' + lines.join('\n') + '\n```', { min: 200, target: 1000, max: 3500 });
  assert.ok(parts.length >= 3);
  const joined: string[] = [];
  for (const part of parts) {
    assert.ok(part.startsWith('```ts\n'));
    assert.ok(part.endsWith('\n```'));
    assert.equal((part.match(/```/gu) ?? []).length % 2, 0, 'each message must close its code fence');
    joined.push(...part.slice('```ts\n'.length, -'\n```'.length).split('\n'));
  }
  assert.deepEqual(joined, lines);
});

test('a heading after an unclosed fence stays code text', () => {
  // Fence suppression keeps every “# …” line inert: the split lands on the
  // plain newline after it, exactly where the old boundary ranks put it.
  const text = '前'.repeat(260) + '。' + '\n```md\n# 假标题\n' + '甲'.repeat(250) + '。';
  assert.deepEqual(splitReadableMessage(text, limits).map(part => part.length), [273, 251]);
});
