import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { markdownToPlainText } from '@azrael/chat-adapter-weixin';

import { sessionsService } from '@/modules/providers/index.js';

import { readImArtifact } from '../im-mcp.service.js';
import { weixinReplyParts } from '../im-weixin-media.service.js';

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

test('IM artifact snapshots enforce project boundaries, link and size limits', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(),'im-artifacts-'));
  try {
    const source = path.join(root,'file.txt');
    await writeFile(source,'sample');
    assert.equal((await readImArtifact(root,'file.txt','file')).data,Buffer.from('sample').toString('base64'));
    await symlink(source,path.join(root,'link'));
    await assert.rejects(readImArtifact(root,'link','file'));
    await link(source,path.join(root,'hard'));
    await assert.rejects(readImArtifact(root,'hard','file'));
    await assert.rejects(readImArtifact(root,'../outside','file'));
    await assert.rejects(readImArtifact(root,'.env','file'));
    await writeFile(path.join(root,'large'),Buffer.alloc(8 * 1024 * 1024 + 1));
    await assert.rejects(readImArtifact(root,'large','file'));
    const larger = await readImArtifact(root,'large','file',20 * 1024 * 1024);
    assert.equal(Buffer.byteLength(larger.data,'base64'),8 * 1024 * 1024 + 1);
    // An MP4 header alone does not establish a video track.
    await writeFile(path.join(root,'invalid.mp4'),Buffer.from('000000186674797069736f6d0000020069736f6d6d703432','hex'));
    assert.equal((await readImArtifact(root,'invalid.mp4','video')).mimeType,'application/octet-stream');
  } finally {
    await rm(root,{recursive:true,force:true});
  }
});

test('Weixin keeps ordered and unordered list markers in plain text', () => {
  const [part] = weixinReplyParts('1. **一步**\n2. 二步\n\n- 备注', markdownToPlainText);
  assert.equal(part.text, '1、一步\n2、二步\n\n• 备注');
});

test('IM ships its image reader and accepts RGBA exports and files in hidden work folders and the active session artifact dir', async () => {
  const manifest = JSON.parse(await readFile(new URL('../../../../package.json',import.meta.url),'utf8'));
  assert.ok(manifest.dependencies.sharp);
  const {default:sharp} = await import('sharp');
  const png = await sharp({create:{width:864,height:1152,channels:4,background:{r:1,g:2,b:3,alpha:0.5}}}).png().toBuffer();
  const tmp = await mkdtemp(path.join(os.tmpdir(),'im-image-'));
  try {
    const root = path.join(tmp,'work');
    const session = path.join(tmp,'artifacts','active');
    const sibling = path.join(tmp,'artifacts','other');
    for (const dir of [path.join(root,'.bot','tmp'),path.join(root,'.cache'),session,sibling]) {
      await mkdir(dir,{recursive:true});
      await writeFile(path.join(dir,'girl.png'),png);
    }
    await writeFile(path.join(session,'report.txt'),'summary');
    await writeFile(path.join(session,'secret.json'),'{}');
    for (const input of ['.bot/tmp/girl.png',path.join(root,'.cache','girl.png'),path.join(session,'girl.png')]) {
      const attachment = await readImArtifact(root,input,'image',undefined,[session]);
      assert.equal(attachment.mimeType,'image/png');
      assert.deepEqual(Buffer.from(attachment.data,'base64'),png);
    }
    const sessionFile = await readImArtifact(root,path.join(session,'report.txt'),'file',undefined,[session]);
    assert.equal(sessionFile.kind,'file');
    assert.equal(sessionFile.filename,'report.txt');
    assert.equal(Buffer.from(sessionFile.data,'base64').toString('utf8'),'summary');
    await assert.rejects(readImArtifact(root,path.join(sibling,'girl.png'),'image',undefined,[session]),/工作目录/);
    await assert.rejects(readImArtifact(root,path.join(sibling,'girl.png'),'file',undefined,[session]),/工作目录/);
    await assert.rejects(readImArtifact(root,path.join(session,'secret.json'),'file',undefined,[session]),/敏感/);
    await symlink(sibling,path.join(root,'.bot','escape'));
    await assert.rejects(readImArtifact(root,'.bot/escape/girl.png','image'),/链接/);
    for (const name of ['.env.local','.git/config','.ssh/config','.bot/tmp/secret.json']) {
      await assert.rejects(readImArtifact(root,name,'file'),/敏感/);
    }
    await writeFile(path.join(root,'bad.png'),'not a PNG');
    await assert.rejects(readImArtifact(root,'bad.png','image'),/图片格式/);
  } finally {
    await rm(tmp,{recursive:true,force:true});
  }
});

test('sessionsService.listSessionArtifactDirs resolves session-scoped dirs through provider facets', () => {
  const dirs = sessionsService.listSessionArtifactDirs('antigravity', 'conv-123');
  assert.ok(dirs.length > 0);
  assert.ok(dirs.every((dir) => path.basename(dir) === 'conv-123'));
  assert.deepEqual(sessionsService.listSessionArtifactDirs('antigravity', '../escape'), []);
  assert.deepEqual(sessionsService.listSessionArtifactDirs('antigravity', '   '), []);
  assert.deepEqual(sessionsService.listSessionArtifactDirs('claude', 'conv-123'), []);
  assert.deepEqual(sessionsService.listSessionArtifactDirs('codex', 'conv-123'), []);
});
