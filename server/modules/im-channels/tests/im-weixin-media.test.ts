import assert from 'node:assert/strict';
import { link, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';

import { markdownToPlainText } from '@azrael/chat-adapter-weixin';

import { createWeixinDelivery, weixinReplyParts } from '../im-weixin-media.service.js';

test('Weixin long replies keep an exact Markdown file and a bounded preview', () => {
  const text = '# 报告\n\n' + '字'.repeat(4001);
  const parts = weixinReplyParts(text, markdownToPlainText);
  assert.equal(parts.length, 2);
  assert.ok(parts[0].text && parts[0].text.length <= 1000);
  assert.match(parts[0].text, /message\.md/);
  assert.ok(parts[1].file && 'filename' in parts[1].file);
  assert.equal(parts[1].file.filename, 'message.md');
  assert.deepEqual(parts[1].file.data, Buffer.from(text));
  assert.ok(weixinReplyParts('字'.repeat(4000), markdownToPlainText).every(part => part.text));
});

test('Weixin keeps indentation across long fenced code segments', () => {
  const code = '    # a_b = 1\n'.repeat(90);
  const parts = weixinReplyParts('```python\n' + code + '```', markdownToPlainText);
  assert.ok(parts.length > 1);
  assert.equal(parts.map(part => part.text).join('\n'), code.trimEnd());
});

test('Weixin long replies break at Markdown headings, never after them', () => {
  const chapter = (title: string, body: string) => `## ${title}\n\n${body}`;
  const article = ['前言。', chapter('一、甲', '甲'.repeat(410) + '。'), chapter('二、乙', '乙'.repeat(410) + '。')].join('\n\n');
  const parts = weixinReplyParts(article, markdownToPlainText).filter(part => part.text);
  assert.equal(parts.length, 2);
  assert.match(parts[0].text!, /^前言。/);
  assert.ok(!parts[0].text!.includes('二、乙'));
  assert.match(parts[1].text!, /^二、乙/);
});

test('Weixin rejects links and oversized staged files without returning a partial set', async () => {
  for (const kind of ['symlink','hardlink','oversize']) {
    const delivery = await createWeixinDelivery();
    try {
      const directory = delivery.instruction.split('\n')[0].split('）')[1];
      const source = path.join(directory,'source.txt');
      const second = path.join(directory,'second.txt');
      await writeFile(source,'sample');
      if (kind === 'symlink') await symlink(source,second);
      else if (kind === 'hardlink') await link(source,second);
      else await writeFile(second,Buffer.alloc(8 * 1024 * 1024 + 1));
      await assert.rejects(delivery.collect());
    } finally {
      await delivery.close();
    }
  }
});

test('Weixin keeps ordered and unordered list markers in plain text', () => {
  const [part] = weixinReplyParts('1. **一步**\n2. 二步\n\n- 备注', markdownToPlainText);
  assert.equal(part.text, '1、一步\n2、二步\n\n• 备注');
});
