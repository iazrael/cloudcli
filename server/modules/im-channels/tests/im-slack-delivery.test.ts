import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { createSlackAdapter, type AttachmentTransport } from '@chat-adapter/slack';

import { getGlobalImageAssetsDir } from '@/shared/index.js';
import type { ImInboundEvent } from '@/shared/types.js';

import { createImCredentialsService } from '../im-credentials.service.js';
import { createImDatabaseService } from '../im-database.service.js';
import {
  postSlackMessage,
  probeSlackUploadScope,
  readSlackInboundAttachments,
  slackPlatformDriver,
} from '../im-slack-transport.service.js';

test('Slack shares a single file with its caption, falls back only on confirmed rejection and respects 429', async () => {
  const input = {
    channelId:'C1', threadTs:'17.42', markdown:'报告',
    attachment:{kind:'file' as const,filename:'report.pdf',mimeType:'application/octet-stream',data:Buffer.from('pdf').toString('base64')},
  };
  const posts: string[] = [];
  let error: Error | undefined;
  const adapter = {
    encodeThreadId: () => 'thread',
    webClient:{filesUploadV2: async (args: unknown) => {
      assert.deepEqual(args,{channel_id:'C1',thread_ts:'17.42',initial_comment:'报告',file:Buffer.from('pdf'),filename:'report.pdf'});
      if (error) throw error;
      return {files:[{files:[{id:'F1'}]}]};
    }},
    postMessage: async (_thread:string, message:{markdown:string}) => {
      posts.push(message.markdown);
      return {id:'fallback'};
    },
  } as unknown as Parameters<typeof postSlackMessage>[0];
  assert.deepEqual(await postSlackMessage(adapter,input),{ok:true,messageTs:'F1'});
  error = new Error('missing_scope');
  assert.deepEqual(await postSlackMessage(adapter,input),{ok:true,messageTs:'fallback'});
  assert.match(posts[0],/报告.*\n.*无法上传/);
  error = Object.assign(new Error('rate limited'),{retryAfter:2});
  const limited = await postSlackMessage(adapter,input);
  assert.ok(!limited.ok && limited.rateLimited && limited.retryAfterMs === 2000);
  error = new Error('timeout');
  const uncertain = await postSlackMessage(adapter,input);
  assert.ok(!uncertain.ok && uncertain.uncertain);
  assert.equal(posts.length,1);
});

test('Slack embeds a private upload by file ID in one image block on the original thread', async () => {
  const uploads: unknown[] = [];
  const messages: Array<{channel:string;thread_ts:string;blocks:Array<{type:string;title:{text:string};slack_file:{id:string}}>}> = [];
  let failure = '';
  const adapter = {
    encodeThreadId: () => 'thread',
    webClient:{
      filesUploadV2: async (args: unknown) => {
        uploads.push(args);
        return {files:[{files:[{id:'F123'}]}]};
      },
      chat:{postMessage:async (args: typeof messages[number]) => {
        if (failure) throw new Error(failure);
        messages.push(args);
        return {ok:true,ts:'18.1'};
      }},
    },
  } as unknown as Parameters<typeof postSlackMessage>[0];
  const attachment = {kind:'image' as const,filename:'picture.png',mimeType:'image/png',data:'YQ=='};
  const result = await postSlackMessage(adapter,{channelId:'D1',threadTs:'17.42',markdown:'预览',attachment});
  assert.deepEqual(result,{ok:true,messageTs:'18.1'});
  assert.deepEqual(uploads,[{filename:'picture.png',file:Buffer.from('a')}]);
  assert.equal(messages.length,1);
  assert.equal(messages[0].channel,'D1');
  assert.equal(messages[0].thread_ts,'17.42');
  assert.equal(messages[0].blocks[0].type,'image');
  assert.equal(messages[0].blocks[0].title.text,'预览');
  assert.deepEqual(messages[0].blocks[0].slack_file,{id:'F123'});
  failure = 'invalid_blocks';
  const retry = await postSlackMessage(adapter,{channelId:'D1',threadTs:null,markdown:'说明',attachment});
  assert.ok(retry.ok);
  assert.deepEqual(uploads[2],{channel_id:'D1',initial_comment:'说明',filename:'picture.png',file:Buffer.from('a')});
  failure = 'timeout';
  const uncertain = await postSlackMessage(adapter,{channelId:'D1',threadTs:null,markdown:'',attachment});
  assert.ok(!uncertain.ok && uncertain.uncertain);
  assert.equal(uploads.length,4);
});

test('Slack reads the granted upload scope independently of accepted scopes', async () => {
  let scopes: string[] | undefined;
  let offline = false;
  const adapter = {webClient:{auth:{test:async () => {
    if (offline) throw new Error('offline');
    return {ok:true,response_metadata:{scopes,acceptedScopes:['files:write']}};
  }}}} as unknown as Parameters<typeof probeSlackUploadScope>[0];
  assert.equal(await probeSlackUploadScope(adapter),'unknown');
  scopes = ['chat:write'];
  assert.equal(await probeSlackUploadScope(adapter),'missing');
  scopes.push('files:write');
  assert.equal(await probeSlackUploadScope(adapter),'granted');
  offline = true;
  assert.equal(await probeSlackUploadScope(adapter),'unknown');
});

test('readSlackInboundAttachments validates images with sharp, enforces 20 MiB and files:read notices, and cleans up partial files on transient errors', async () => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'im-slack-inbound-unit-'));
  const prevDataDir = process.env.CLOUDCLI_DATA_DIR;
  process.env.CLOUDCLI_DATA_DIR = tempDir;
  try {
    const { default: sharp } = await import('sharp');
    const png = await sharp({
      create: { width: 2, height: 2, channels: 4, background: { r: 10, g: 120, b: 240, alpha: 1 } },
    }).png().toBuffer();

    // 1. Mixed text + valid image + markdown file
    const okResult = await readSlackInboundAttachments('请核对截图和说明', [
      { type: 'image', name: 'shot.png', mimeType: 'image/png', size: png.length, fetchData: async () => png },
      { type: 'file', name: 'notes.md', mimeType: 'text/markdown', size: 12, fetchData: async () => Buffer.from('# Release OK') },
    ]);
    assert.equal(okResult.text, '请核对截图和说明\n[图片 1]\n[文件 2]');
    assert.equal(okResult.hasFileAttachment, true);
    assert.equal(okResult.permanentFailureNotice, null);
    assert.equal(okResult.attachments.length, 2);
    assert.equal(okResult.attachments[0]?.mimeType, 'image/png');
    assert.deepEqual(await readFile(okResult.attachments[0]!.path), png);
    assert.equal(await readFile(okResult.attachments[1]!.path, 'utf8'), '# Release OK');

    // 2. Standalone uninstructed missing `files:read` returns permanentFailureNotice without throwing
    const missingScope = await readSlackInboundAttachments('', [
      {
        type: 'file',
        name: 'secret.pdf',
        mimeType: 'application/pdf',
        size: 100,
        fetchData: async () => {
          throw new Error('Failed to download file from Slack: received HTML login page instead of file data. Ensure your Slack app has the "files:read" OAuth scope.');
        },
      },
    ]);
    assert.equal(missingScope.attachments.length, 0);
    assert.match(missingScope.permanentFailureNotice ?? '', /files:read/);

    // 3. Oversized (> 20 MiB) file skipped before download
    let oversizeFetched = false;
    const oversized = await readSlackInboundAttachments('', [
      {
        type: 'file',
        name: 'huge.zip',
        mimeType: 'application/zip',
        size: 21 * 1024 * 1024,
        fetchData: async () => {
          oversizeFetched = true;
          return Buffer.alloc(1);
        },
      },
    ]);
    assert.equal(oversizeFetched, false);
    assert.equal(oversized.attachments.length, 0);
    assert.match(oversized.permanentFailureNotice ?? '', /20 MiB/);

    // 4. Transient download error on second attachment deletes already-written first attachment and rethrows
    const assetsDir = getGlobalImageAssetsDir();
    const assetsBefore = fs.readdirSync(assetsDir);
    await assert.rejects(
      () => readSlackInboundAttachments('重试测试', [
        { type: 'file', name: 'first.txt', mimeType: 'text/plain', size: 5, fetchData: async () => Buffer.from('first') },
        { type: 'file', name: 'second.txt', mimeType: 'text/plain', size: 6, fetchData: async () => { throw new Error('ECONNRESET'); } },
      ]),
      /ECONNRESET/,
    );
    const assetsAfter = fs.readdirSync(assetsDir);
    assert.deepEqual(assetsAfter, assetsBefore, 'partial files from failed download must be cleaned up');
  } finally {
    if (prevDataDir === undefined) delete process.env.CLOUDCLI_DATA_DIR;
    else process.env.CLOUDCLI_DATA_DIR = prevDataDir;
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('slackPlatformDriver enforces pre/post-download ownership, blocks unauthorized downloads, and reuses or invalidates in-media cache', async (t) => {
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'im-slack-transport-own-'));
  const prevDataDir = process.env.CLOUDCLI_DATA_DIR;
  process.env.CLOUDCLI_DATA_DIR = tempDir;

  const db = createImDatabaseService({ imDatabasePath: ':memory:', skipRuntimeLock: true });
  assert.equal(db.initialize().ok, true);
  const credentials = createImCredentialsService({ filePath: path.join(tempDir, 'creds.json') });

  try {
    const saved = credentials.saveSlackCredentials({
      botToken: 'xoxb-real-token',
      appToken: 'xapp-real-token',
      signingSecret: 'signing-secret',
    });
    const conn = db.createConnection({
      platform: 'slack',
      displayName: 'Slack Ownership Test',
      externalInstallationId: 'T_OWN:A_OWN',
      workspaceId: 'T_OWN',
      botId: 'bot-own-1',
      credentialRef: saved.credentialRef,
      credentialMask: saved.credentialMask,
    });
    db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'T_OWN',
      externalUserId: 'U_AUTH',
      principalUserId: 1,
      scope: 'dm_only',
    });

    const inboundEvents: ImInboundEvent[] = [];
    let downloadCalls = 0;
    let lastAuthHeader: string | undefined;
    let onDownloadHook: (() => void) | null = null;
    let capturedAdapter!: ReturnType<typeof createSlackAdapter>;

    const fileTransport: AttachmentTransport = async (_url, _signal, headers) => {
      downloadCalls += 1;
      lastAuthHeader = headers?.authorization;
      onDownloadHook?.();
      const payload = Buffer.from('# Design Spec\nContent');
      const stream = Readable.from([payload]);
      return Object.assign(stream, {
        statusCode: 200,
        statusMessage: 'OK',
        headers: {
          'content-type': 'text/markdown',
          'content-length': String(payload.length),
        },
      }) as unknown as IncomingMessage;
    };

    const transport = await slackPlatformDriver.createTransport({
      connection: conn,
      credentials,
      db,
      onInbound: async (ev) => { inboundEvents.push(ev); },
      onUnexpectedDisconnect: () => {},
      overrides: {
        fileTransport,
        createAdapter: (cfg: Parameters<typeof createSlackAdapter>[0]) => {
          const mockApiCall = async (method: string, options?: Record<string, unknown>) => {
            if (method === 'auth.test') {
              return { ok: true, user_id: 'U_BOT', bot_id: 'B_BOT', team_id: 'T_OWN', user: 'cloudcli' };
            }
            if (method === 'users.info') {
              const uid = String(options?.user ?? 'U_USER');
              return { ok: true, user: { id: uid, name: uid.toLowerCase(), real_name: uid, is_bot: false } };
            }
            if (method === 'usergroups.list') {
              return { ok: true, usergroups: [] };
            }
            return { ok: true };
          };
          const proto = Object.getPrototypeOf(
            createSlackAdapter({ mode: 'socket', botToken: 'xoxb-seed', appToken: 'xapp-seed' }).webClient,
          ) as { apiCall: typeof mockApiCall };
          t.mock.method(proto, 'apiCall', mockApiCall);
          const adapter = createSlackAdapter(cfg);
          (adapter as unknown as { startSocketMode: () => Promise<void> }).startSocketMode = async () => {};
          (adapter as unknown as { disconnect: () => Promise<void> }).disconnect = async () => {};
          (adapter.webClient as unknown as { apiCall: typeof mockApiCall }).apiCall = mockApiCall;
          capturedAdapter = adapter;
          return adapter;
        },
      },
    });

    await transport.start();
    const routeSocket = (capturedAdapter as unknown as {
      routeSocketEvent: (
        body: Record<string, unknown>,
        eventType: string,
        ack: () => Promise<void>,
        options?: unknown,
        retryNum?: number,
      ) => Promise<void>;
    }).routeSocketEvent.bind(capturedAdapter);

    const makeFileShareEnvelope = (eventId: string, user: string, ts: string, text: string) => ({
      event_id: eventId,
      team_id: 'T_OWN',
      event: {
        type: 'message',
        subtype: 'file_share',
        channel_type: 'im',
        channel: 'D_OWN',
        user,
        text,
        ts,
        team: 'T_OWN',
        files: [{
          id: `F_${ts}`,
          name: 'spec.md',
          mimetype: 'text/markdown',
          size: 21,
          url_private: 'https://files.slack.com/files-pri/T_OWN-F1/spec.md',
        }],
      },
    });

    // 1. Unauthorized Slack user must NOT trigger any CDN download.
    await routeSocket(makeFileShareEnvelope('Ev_unauth', 'U_STRANGER', '1700.01', ''), 'events_api', async () => {});
    assert.equal(downloadCalls, 0, 'unauthorized user must never trigger file download');
    assert.equal(inboundEvents.length, 1);
    assert.equal(inboundEvents[0]?.externalUserId, 'U_STRANGER');
    assert.equal(inboundEvents[0]?.attachmentCount ?? 0, 0);

    // 2. Authorized uninstructed file downloads with Bearer token, saves `in-media`, and reports `hasInstruction: false, hasFileAttachment: true`.
    await routeSocket(makeFileShareEnvelope('Ev_auth_1', 'U_AUTH', '1700.02', ''), 'events_api', async () => {});
    assert.equal(downloadCalls, 1);
    assert.equal(lastAuthHeader, 'Bearer xoxb-real-token');
    assert.equal(inboundEvents.length, 2);
    assert.equal(inboundEvents[1]?.text, '[文件 1]');
    assert.equal(inboundEvents[1]?.hasInstruction, false);
    assert.equal(inboundEvents[1]?.hasFileAttachment, true);
    assert.equal(inboundEvents[1]?.attachmentCount, 1);
    assert.ok(db.getInboundMediaSnapshot(conn.connection_id, '1700.02'));

    // 3. Reset during async download (`in-epoch` bump) drops the batch and cleans up disk file.
    onDownloadHook = () => {
      db.resetConversationInboundState(conn.connection_id, 'dm:T_OWN:D_OWN:U_AUTH');
    };
    await routeSocket(makeFileShareEnvelope('Ev_mid_reset', 'U_AUTH', '1700.03', '分析这个文件'), 'events_api', async () => {});
    onDownloadHook = null;
    assert.equal(downloadCalls, 2);
    assert.equal(inboundEvents.length, 2, 'batch whose ownership changed mid-download must be dropped');
    assert.equal(db.getInboundMediaSnapshot(conn.connection_id, '1700.03'), null);

    // 4. Stale `in-media` snapshot after `config_version` bump is invalidated on replay without re-downloading.
    db.updateConnection(conn.connection_id, {
      remotePermissionMode: 'default',
      bumpConfigVersion: true,
    });
    // Clear SDK dedupe marker to simulate replay against stale snapshot.
    db.sdkStateDelete(`conn:${conn.connection_id}:kv`, 'slack:event-delivered:Ev_auth_1');
    db.sdkStateDelete(`conn:${conn.connection_id}:kv`, 'dedupe:slack:1700.02');
    await routeSocket(makeFileShareEnvelope('Ev_auth_1', 'U_AUTH', '1700.02', ''), 'events_api', async () => {}, undefined, 1);
    assert.equal(downloadCalls, 2, 'stale snapshot replay must not re-download');
    assert.equal(inboundEvents.length, 2, 'stale snapshot replay must not deliver to bumped config');
    assert.equal(db.getInboundMediaSnapshot(conn.connection_id, '1700.02'), null);

    await transport.stop();
  } finally {
    db.close();
    if (prevDataDir === undefined) delete process.env.CLOUDCLI_DATA_DIR;
    else process.env.CLOUDCLI_DATA_DIR = prevDataDir;
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Slack transport cleans staged files on rejected onInbound and blocks IPv4-mapped IPv6 SSRF via proxy', async (t) => {
  const prevDataDir = process.env.CLOUDCLI_DATA_DIR;
  const prevProxy = process.env.HTTPS_PROXY;
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-slack-reject-ssrf-'));
  process.env.CLOUDCLI_DATA_DIR = tempDir;
  const db = createImDatabaseService({ imDatabasePath: ':memory:', skipRuntimeLock: true });
  assert.equal(db.initialize().ok, true);
  const credentials = createImCredentialsService({ filePath: path.join(tempDir, 'creds.json') });
  const savedCreds = credentials.saveSlackCredentials({
    botToken: 'xoxb-rej',
    appToken: 'xapp-rej',
  });
  try {
    const conn = db.createConnection({
      botId: 'bot-reject',
      platform: 'slack',
      displayName: 'RejectBot',
      workspaceId: 'T_REJ',
      externalInstallationId: 'T_REJ:cred-rej',
      credentialRef: savedCreds.credentialRef,
      credentialMask: savedCreds.credentialMask,
      enabled: true,
    });
    db.createBinding({
      connectionId: conn.connection_id,
      workspaceId: 'T_REJ',
      externalUserId: 'U_REJ',
      principalUserId: 1,
    });

    const stagedAssetDir = getGlobalImageAssetsDir();
    let capturedAdapter: ReturnType<typeof createSlackAdapter> | null = null;
    const mockApiCall = async (method: string, options?: Record<string, unknown>) => {
      if (method === 'auth.test') {
        return { ok: true, user_id: 'U_BOT', bot_id: 'B_BOT', team_id: 'T_REJ', user: 'cloudcli' };
      }
      if (method === 'users.info') {
        const uid = String(options?.user ?? 'U_REJ');
        return { ok: true, user: { id: uid, name: uid.toLowerCase(), real_name: uid, is_bot: false } };
      }
      if (method === 'usergroups.list') {
        return { ok: true, usergroups: [] };
      }
      return { ok: true };
    };
    const proto = Object.getPrototypeOf(
      createSlackAdapter({ mode: 'socket', botToken: 'xoxb-seed', appToken: 'xapp-seed' }).webClient,
    ) as { apiCall: typeof mockApiCall };
    t.mock.method(proto, 'apiCall', mockApiCall);
    const mockFileTransport: AttachmentTransport = async () => Object.assign(
      Readable.from([Buffer.from('reject-me')]),
      { statusCode: 200, headers: { 'content-type': 'text/plain' } },
    ) as unknown as IncomingMessage;

    const transport = await slackPlatformDriver.createTransport({
      connection: conn,
      credentials,
      db,
      onUnexpectedDisconnect: () => {},
      onInbound: async () => ({ accepted: false, reason: 'queue_full' }),
      overrides: {
        fileTransport: mockFileTransport,
        createAdapter: (cfg: Parameters<typeof createSlackAdapter>[0]) => {
          const adapter = createSlackAdapter(cfg);
          (adapter as unknown as { startSocketMode: () => Promise<void> }).startSocketMode = async () => {};
          (adapter as unknown as { disconnect: () => Promise<void> }).disconnect = async () => {};
          (adapter.webClient as unknown as { apiCall: typeof mockApiCall }).apiCall = mockApiCall;
          capturedAdapter = adapter;
          return adapter;
        },
      },
    });
    await transport.start();
    let routeSocket = (capturedAdapter as unknown as {
      routeSocketEvent: (body: Record<string, unknown>, type: string, ack: () => Promise<void>) => Promise<void>;
    }).routeSocketEvent.bind(capturedAdapter);

    await routeSocket({
      event_id: 'Ev_rej_1',
      team_id: 'T_REJ',
      event: {
        type: 'message',
        subtype: 'file_share',
        channel: 'D_REJ',
        channel_type: 'im',
        user: 'U_REJ',
        ts: '1700.99',
        text: 'hello',
        files: [{
          id: 'F_REJ',
          name: 'orphan.txt',
          mimetype: 'text/plain',
          size: 9,
          url_private_download: 'https://files.slack.com/files-pri/T_REJ-F_REJ/download/orphan.txt',
        }],
      },
    }, 'events_api', async () => {});

    assert.equal(db.getInboundMediaSnapshot(conn.connection_id, '1700.99'), null);
    const leftoverFiles = fs.existsSync(stagedAssetDir) ? fs.readdirSync(stagedAssetDir) : [];
    assert.deepEqual(leftoverFiles, [], 'rejected onInbound must remove staged attachment files');
    await transport.stop();

    // Proxy SSRF check: WHATWG URL normalizes `[::ffff:127.0.0.1]` to `[::ffff:7f00:1]`.
    process.env.HTTPS_PROXY = 'http://127.0.0.1:9';
    let proxyReply = '';
    const ssrfTransport = await slackPlatformDriver.createTransport({
      connection: conn,
      credentials,
      db,
      onUnexpectedDisconnect: () => {},
      onInbound: async () => ({ accepted: true }),
      overrides: {
        createAdapter: (cfg: Parameters<typeof createSlackAdapter>[0]) => {
          const adapter = createSlackAdapter(cfg);
          (adapter as unknown as { startSocketMode: () => Promise<void> }).startSocketMode = async () => {};
          (adapter as unknown as { disconnect: () => Promise<void> }).disconnect = async () => {};
          (adapter.webClient as unknown as { apiCall: typeof mockApiCall }).apiCall = mockApiCall;
          (adapter as unknown as { postMessage: (_t: string, msg: { markdown?: string }) => Promise<{ id: string }> }).postMessage =
            async (_t, msg) => { proxyReply = String(msg.markdown ?? ''); return { id: 'm1' }; };
          capturedAdapter = adapter;
          return adapter;
        },
      },
    });
    await ssrfTransport.start();
    routeSocket = (capturedAdapter as unknown as {
      routeSocketEvent: (body: Record<string, unknown>, type: string, ack: () => Promise<void>) => Promise<void>;
    }).routeSocketEvent.bind(capturedAdapter);
    for (const [idx, badUrl] of [
      'https://[::ffff:127.0.0.1]/secret.txt',
      'https://[::ffff:169.254.169.254]/latest/meta-data',
      'https://[fe90::1]/internal.txt',
    ].entries()) {
      proxyReply = '';
      await routeSocket({
        event_id: `Ev_ssrf_${idx}`,
        team_id: 'T_REJ',
        event: {
          type: 'message',
          subtype: 'file_share',
          channel: 'D_REJ',
          channel_type: 'im',
          user: 'U_REJ',
          ts: `1701.0${idx}`,
          text: '',
          files: [{
            id: `F_SSRF_${idx}`,
            name: 'probe.txt',
            mimetype: 'text/plain',
            size: 4,
            url_private_download: badUrl,
          }],
        },
      }, 'events_api', async () => {});
      assert.match(proxyReply, /无法读取|下载失败/, `expected SSRF URL ${badUrl} to be refused`);
    }
    await ssrfTransport.stop();
  } finally {
    db.close();
    if (prevDataDir === undefined) delete process.env.CLOUDCLI_DATA_DIR;
    else process.env.CLOUDCLI_DATA_DIR = prevDataDir;
    if (prevProxy === undefined) delete process.env.HTTPS_PROXY;
    else process.env.HTTPS_PROXY = prevProxy;
    await rm(tempDir, { recursive: true, force: true });
  }
});
