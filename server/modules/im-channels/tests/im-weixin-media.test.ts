import assert from 'node:assert/strict';
import { link, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { markdownToPlainText } from '@azrael/chat-adapter-weixin';

import { closeConnection, initializeDatabase } from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import type { ImInboundEvent } from '@/shared/types.js';

import { createImDatabaseService } from '../im-database.service.js';
import { readImArtifact } from '../im-mcp.service.js';
import { weixinReplyParts } from '../im-weixin-media.service.js';
import { createWeixinTransport, weixinPlatformDriver } from '../im-weixin-transport.service.js';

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
    const sessionNested = path.join(session,'charts','daily');
    const sibling = path.join(tmp,'artifacts','other');
    const symlinkSession = path.join(tmp,'artifacts','linked-session');
    for (const dir of [path.join(root,'.bot','tmp'),path.join(root,'.cache'),session,sessionNested,sibling]) {
      await mkdir(dir,{recursive:true});
      await writeFile(path.join(dir,'girl.png'),png);
    }
    await symlink(sibling, symlinkSession);
    await writeFile(path.join(session,'report.txt'),'summary');
    await writeFile(path.join(sessionNested,'summary.md'),'nested-summary');
    await writeFile(path.join(session,'secret.json'),'{}');
    for (const input of [
      '.bot/tmp/girl.png',
      path.join(root,'.cache','girl.png'),
      path.join(session,'girl.png'),
      path.join(sessionNested,'girl.png'),
    ]) {
      const attachment = await readImArtifact(root,input,'image',undefined,[session]);
      assert.equal(attachment.mimeType,'image/png');
      assert.deepEqual(Buffer.from(attachment.data,'base64'),png);
    }
    const sessionFile = await readImArtifact(root,path.join(session,'report.txt'),'file',undefined,[session]);
    assert.equal(sessionFile.kind,'file');
    assert.equal(sessionFile.filename,'report.txt');
    assert.equal(Buffer.from(sessionFile.data,'base64').toString('utf8'),'summary');
    const nestedSessionFile = await readImArtifact(root,path.join(sessionNested,'summary.md'),'file',undefined,[session]);
    assert.equal(nestedSessionFile.filename,'summary.md');
    assert.equal(Buffer.from(nestedSessionFile.data,'base64').toString('utf8'),'nested-summary');
    await assert.rejects(readImArtifact(root,path.join(sibling,'girl.png'),'image',undefined,[session]),/工作目录/);
    await assert.rejects(readImArtifact(root,path.join(sibling,'girl.png'),'file',undefined,[session]),/工作目录/);
    await assert.rejects(readImArtifact(root,path.join(symlinkSession,'girl.png'),'image',undefined,[symlinkSession]),/链接/);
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
  assert.equal(sessionsService.supportsSessionArtifactDirs('antigravity'), true);
  assert.equal(sessionsService.supportsSessionArtifactDirs('claude'), false);
  assert.equal(sessionsService.supportsSessionArtifactDirs('codex'), false);
  const dirs = sessionsService.listSessionArtifactDirs('antigravity', 'conv-123');
  assert.ok(dirs.length > 0);
  assert.ok(dirs.every((dir) => path.basename(dir) === 'conv-123'));
  assert.deepEqual(sessionsService.listSessionArtifactDirs('antigravity', '../escape'), []);
  assert.deepEqual(sessionsService.listSessionArtifactDirs('antigravity', '   '), []);
  assert.deepEqual(sessionsService.listSessionArtifactDirs('claude', 'conv-123'), []);
  assert.deepEqual(sessionsService.listSessionArtifactDirs('codex', 'conv-123'), []);
});

test('Weixin transport enforces single ownership path across initial session, async reset/session switch, cache replay, and legacy wx-out delivery', async () => {
  const prevDb = process.env.DATABASE_PATH;
  const prevImDb = process.env.IM_DATABASE_PATH;
  process.env.DATABASE_PATH = ':memory:';
  delete process.env.IM_DATABASE_PATH;
  closeConnection();

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'im-wx-ownership-'));
  try {
    await initializeDatabase();
    const db = createImDatabaseService({ imDatabasePath: path.join(tempDir, 'im.db'), skipRuntimeLock: true });
    assert.equal(db.initialize().ok, true);

    const conn = db.createConnection({
      platform: 'weixin',
      displayName: 'WX Ownership',
      externalInstallationId: 'wx-acc-1',
      workspaceId: 'wx-acc-1',
      botId: 'bot-wx-1',
      credentialRef: 'cred-wx-1',
      credentialMask: 'wx***1',
      remotePermissionMode: 'default',
    });
    const binding = db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'wx-acc-1',
      externalUserId: 'wx-owner-1',
      principalUserId: 1,
      scope: 'dm_only',
    });
    const bindingVersion = `${binding.binding_id}:${conn.credential_ref}`;

    type FakeBatch = {
      id: string;
      threadId: string;
      bindingVersion: string;
      command: boolean;
      text: string;
      events: Array<{
        text: string;
        parts: Array<{ type: 'text'; text: string } | { type: 'attachment'; index: number }>;
        attachments: Array<{ index: number; status: 'stored'; type: 'file' | 'image'; name: string; mimeType: string; ref: string }>;
      }>;
      assertAuthorized: () => Promise<void>;
    };

    let capturedReceive: ((batch: FakeBatch) => Promise<void>) | null = null;
    let readAttachmentCalls = 0;
    let onReadAttachment: ((ref: string) => Promise<Buffer>) | null = null;
    const postedTexts: Array<{ threadId: string; text: string; sendId: string }> = [];
    const postedOrdered: Array<{ threadId: string; parts: unknown[]; sendId: string }> = [];
    let failOrderedOnce = false;

    const inboundEvents: ImInboundEvent[] = [];

    const transport = await createWeixinTransport({
      connection: conn,
      credentials: {
        accountId: 'wx-acc-1',
        ownerId: 'wx-owner-1',
        token: 'tok-1',
        baseUrl: 'http://127.0.0.1:9',
      },
      db,
      onInbound: async (ev) => {
        inboundEvents.push(ev);
      },
      load: async () => ({
        ILINK_PROTOCOL_VERSION: '3.0.0-beta-1',
        markdownToPlainText,
        decodeThreadId: () => ({ accountId: 'wx-acc-1', userId: 'wx-owner-1' }),
        startWeixinLogin: async () => { throw new Error('unused'); },
        WeixinBatchInbox: class {
          constructor(opts: { receive: (batch: FakeBatch) => Promise<void> }) {
            capturedReceive = opts.receive;
          }
          purgeTerminal() {}
          async readAttachment(_threadId: string, ref: string): Promise<Buffer> {
            readAttachmentCalls += 1;
            if (onReadAttachment) {
              return onReadAttachment(ref);
            }
            return Buffer.from(`content:${ref}`);
          }
        } as unknown as Awaited<ReturnType<typeof import('../im-weixin-transport.service.js').loadWeixinPackage>>['WeixinBatchInbox'],
        createWeixinAdapter: () => ({
          name: 'weixin',
          initialize: async () => undefined,
          disconnect: async () => undefined,
          postText: async (threadId: string, text: string, opts: { sendId: string }) => {
            postedTexts.push({ threadId, text, sendId: opts.sendId });
            return { id: `txt-${postedTexts.length}` };
          },
          postOrdered: async (threadId: string, parts: unknown[], opts: { sendId: string }) => {
            if (failOrderedOnce) {
              failOrderedOnce = false;
              const err = Object.assign(new Error('upload interrupted'), {
                receipt: {
                  sendId: opts.sendId,
                  threadId,
                  parts: [{ status: 'not-attempted' }],
                },
              });
              throw err;
            }
            postedOrdered.push({ threadId, parts, sendId: opts.sendId });
            return { parts: [{ messageId: `ord-${postedOrdered.length}` }] };
          },
        }) as unknown as ReturnType<Awaited<ReturnType<typeof import('../im-weixin-transport.service.js').loadWeixinPackage>>['createWeixinAdapter']>,
      }),
    });

    assert.ok(capturedReceive);
    const receive = capturedReceive as (batch: FakeBatch) => Promise<void>;

    // 1. Normal initial session creation (sessionId=null before first turn): must deliver and cache with ownership.
    await receive({
      id: 'ev-first-session',
      threadId: 'wx-dm-1',
      bindingVersion,
      command: false,
      text: '帮我分析这个文件',
      events: [{
        text: '帮我分析这个文件',
        parts: [{ type: 'attachment', index: 0 }, { type: 'text', text: '帮我分析这个文件' }],
        attachments: [{ index: 0, status: 'stored', type: 'file', name: 'init.txt', mimeType: 'text/plain', ref: 'ref-init' }],
      }],
      assertAuthorized: async () => undefined,
    });
    assert.equal(inboundEvents.length, 1);
    assert.match(inboundEvents[0]!.text, /帮我分析这个文件/);
    assert.ok(db.getInboundMediaSnapshot(conn.connection_id, 'ev-first-session'));

    // 2. Controlled async reset during media reading: even with text instruction, pre-reset attachment
    // must NOT be re-attributed to afterOwner or delivered to the new session.
    onReadAttachment = async (ref) => {
      db.resetConversationInboundState(conn.connection_id, 'dm:wx-acc-1:wx-dm-1:wx-owner-1');
      return Buffer.from(`stale:${ref}`);
    };
    await receive({
      id: 'ev-async-reset',
      threadId: 'wx-dm-1',
      bindingVersion,
      command: false,
      text: '读取中发生重置的文字和文件',
      events: [{
        text: '读取中发生重置的文字和文件',
        parts: [{ type: 'attachment', index: 0 }, { type: 'text', text: '读取中发生重置的文字和文件' }],
        attachments: [{ index: 0, status: 'stored', type: 'file', name: 'stale.txt', mimeType: 'text/plain', ref: 'ref-stale' }],
      }],
      assertAuthorized: async () => undefined,
    });
    onReadAttachment = null;
    assert.equal(inboundEvents.length, 1, 'batch whose ownership changed mid-read must be dropped');
    assert.equal(db.getInboundMediaSnapshot(conn.connection_id, 'ev-async-reset'), null);

    // 3. Cache replay after ownership change (config_version bump / session switch):
    // must discard stale in-media cache without re-reading attachment or delivering into new turn.
    const readsBeforeReplay = readAttachmentCalls;
    db.updateConnection(conn.connection_id, {
      remotePermissionMode: 'acceptEdits',
      bumpConfigVersion: true,
    });
    await receive({
      id: 'ev-first-session',
      threadId: 'wx-dm-1',
      bindingVersion,
      command: false,
      text: '帮我分析这个文件',
      events: [{
        text: '帮我分析这个文件',
        parts: [{ type: 'attachment', index: 0 }, { type: 'text', text: '帮我分析这个文件' }],
        attachments: [{ index: 0, status: 'stored', type: 'file', name: 'init.txt', mimeType: 'text/plain', ref: 'ref-init' }],
      }],
      assertAuthorized: async () => undefined,
    });
    assert.equal(readAttachmentCalls, readsBeforeReplay, 'stale cache replay must not re-read old attachment');
    assert.equal(inboundEvents.length, 1, 'stale cache replay must not deliver into new config/session');
    assert.equal(db.getInboundMediaSnapshot(conn.connection_id, 'ev-first-session'), null);

    // 4. Legacy `final:weixin-files` / `wx-out` compatibility: retry, success + cleanup, missing error,
    // and normal text isolation.
    const legacyOutbox = db.enqueueOutboxIdempotent({
      inboxId: 'legacy-inbox-1',
      connectionId: conn.connection_id,
      segmentKey: 'final:weixin-files',
      channelId: 'wx-dm-1',
      threadTs: null,
      externalUserId: 'wx-owner-1',
      principalUserId: 1,
      contentMarkdown: '历史附件说明',
    }).row;
    db.sdkStateSet(
      `conn:${conn.connection_id}:wx-out`,
      'legacy-inbox-1',
      JSON.stringify([{ filename: 'old.txt', mimeType: 'text/plain', data: Buffer.from('legacy-data').toString('base64') }]),
      null,
    );

    // 4a. Retryable failure keeps legacy wx-out snapshot intact.
    failOrderedOnce = true;
    const retryRes = await transport.postMessage({
      channelId: 'wx-dm-1',
      threadTs: null,
      markdown: '历史附件说明',
      sendId: legacyOutbox.outbox_id,
    });
    assert.equal(retryRes.ok, false);
    assert.equal(retryRes.permanent, false);
    assert.ok(db.sdkStateGet(`conn:${conn.connection_id}:wx-out`, 'legacy-inbox-1'));

    // 4b. Retry succeeds, posts ordered parts with attachment, and cleans up wx-out snapshot.
    const okRes = await transport.postMessage({
      channelId: 'wx-dm-1',
      threadTs: null,
      markdown: '历史附件说明',
      sendId: legacyOutbox.outbox_id,
    });
    assert.equal(okRes.ok, true);
    assert.equal(postedOrdered.length, 1);
    assert.equal(postedOrdered[0]!.parts.length, 2);
    assert.equal(db.sdkStateGet(`conn:${conn.connection_id}:wx-out`, 'legacy-inbox-1'), null);

    // 4c. Missing wx-out snapshot on legacy row fails permanently rather than silently dropping attachments.
    const missingOutbox = db.enqueueOutboxIdempotent({
      inboxId: 'legacy-inbox-missing',
      connectionId: conn.connection_id,
      segmentKey: 'final:weixin-files',
      channelId: 'wx-dm-1',
      threadTs: null,
      externalUserId: 'wx-owner-1',
      principalUserId: 1,
      contentMarkdown: '缺少快照',
    }).row;
    const missingRes = await transport.postMessage({
      channelId: 'wx-dm-1',
      threadTs: null,
      markdown: '缺少快照',
      sendId: missingOutbox.outbox_id,
    });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.permanent, true);
    assert.match(missingRes.error, /微信附件不可用/);

    // 4d. Ordinary text (`final:0`) must never read legacy `wx-out` even if a snapshot exists for that inbox_id.
    const normalOutbox = db.enqueueOutboxIdempotent({
      inboxId: 'normal-inbox-1',
      connectionId: conn.connection_id,
      segmentKey: 'final:0',
      channelId: 'wx-dm-1',
      threadTs: null,
      externalUserId: 'wx-owner-1',
      principalUserId: 1,
      contentMarkdown: '普通回复文本',
    }).row;
    db.sdkStateSet(
      `conn:${conn.connection_id}:wx-out`,
      'normal-inbox-1',
      JSON.stringify([{ filename: 'should-not-send.txt', mimeType: 'text/plain', data: Buffer.from('x').toString('base64') }]),
      null,
    );
    const normalRes = await transport.postMessage({
      channelId: 'wx-dm-1',
      threadTs: null,
      markdown: '普通回复文本',
      sendId: normalOutbox.outbox_id,
    });
    assert.equal(normalRes.ok, true);
    assert.equal(postedTexts.length, 1);
    assert.equal(postedTexts[0]!.text, '普通回复文本');
    assert.equal(postedOrdered.length, 1, 'ordinary final:0 must not enter legacy wx-out ordered path');

    await transport.stop();
    db.close();
  } finally {
    closeConnection();
    if (prevDb === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDb;
    if (prevImDb === undefined) delete process.env.IM_DATABASE_PATH;
    else process.env.IM_DATABASE_PATH = prevImDb;
    await rm(tempDir, { recursive: true, force: true });
  }
});
