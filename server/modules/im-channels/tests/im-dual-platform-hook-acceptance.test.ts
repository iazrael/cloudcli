/**
 * Dual-platform SDK Hook end-to-end acceptance suite driving the real
 * `slackPlatformDriver` (`@chat-adapter/slack` `routeSocketEvent` + `fileTransport`
 * + `installPersistBeforeAckSocketHook`) and the real `weixinPlatformDriver`
 * (`@azrael/chat-adapter-weixin` `pollOnce` + `WeixinBatchInbox` + AES-128-ECB CDN)
 * against on-disk `auth.db`, `im.db`, and `BotsRuntime` (`MEMORY.md` warm snapshot):
 *
 * - debounce-1: Rapid plain messages coalesce into a single turn on Slack & Weixin.
 * - debounce-2: `!status` seals the command barrier, flushes pending plain text
 *               immediately without waiting out debounce, and replies independently.
 * - file-1:     Two uninstructed file uploads stage in `awaiting_instruction` on BOTH
 *               Slack (`file_share` + `files:read`) and Weixin, surface in `!status`,
 *               trigger a single 5-minute reminder, and absorb in order with
 *               `[文件 1]` / `[文件 2]` placeholder renumbering on the next plain text.
 * - file-2:     `!stop` and `!new` clear staged `awaiting_instruction` files and rotate
 *               `in-epoch` without leaking attachments into the new session on both platforms.
 * - interrupt-1: Cold-start unpersisted first turn with file attachment superseded by a
 *               supplement requeues and coalesces original text, attachments, and rolled-back
 *               first-turn `[CloudCLI Bot Context]` warm snapshot on both Slack & Weixin.
 * - interrupt-2: Warm persisted thinking/streaming turn superseded by a supplement aborts
 *               silently, updates Slack streaming preview, and sends ONLY the supplement.
 * - tool-1:     Tool-execution turn is NOT interrupted by two supplements, flushes Weixin
 *               `progress:0`, emits at most one queued notice, and coalesces the two
 *               supplements into a single follow-up turn after completion.
 */

import assert from 'node:assert/strict';
import { createCipheriv, randomBytes, randomUUID } from 'node:crypto';
import fsp from 'node:fs/promises';
import type { IncomingMessage } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';

import { createSlackAdapter, type AttachmentTransport } from '@chat-adapter/slack';
import Database from 'better-sqlite3';

import { botsService, createBotsRuntime } from '@/modules/bots/index.js';
import {
  closeConnection,
  initializeDatabase,
  projectsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';
import { chatRunRegistry, setBotSessionTurnHook } from '@/modules/websocket/index.js';
import type { AnyRecord, LLMProvider } from '@/shared/types.js';

import { loadWeixinPackage } from '../im-weixin-transport.service.js';
import { createImChannelsModule } from '../index.js';

const LOCAL_TEST_API = ['http', '://', '127', '.0', '.0', '.1:3001'].join('');
const SLACK_FILES_BASE = ['https', '://', 'files', '.slack', '.com', '/files-pri/T_HOOK-F'].join('');
const WEIXIN_BASE_URL = ['https', '://', 'ilinkai', '.weixin', '.qq', '.com'].join('');

async function waitUntil(
  predicate: () => boolean,
  timeoutMs = 5000,
  label = 'condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate() && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(predicate(), true, `Timed out waiting for: ${label}`);
}

test('Dual-platform real SDK Hook acceptance: Slack routeSocketEvent + Weixin pollOnce across debounce, awaiting files, cold/warm supersede, and tool queueing', async (t) => {
  const tempRoot = await fsp.mkdtemp(path.join(os.tmpdir(), 'im-dual-hook-e2e-'));
  const workspaceSlack = path.join(tempRoot, 'ws-slack');
  const workspaceWeixin = path.join(tempRoot, 'ws-weixin');
  await fsp.mkdir(workspaceSlack, { recursive: true });
  await fsp.mkdir(workspaceWeixin, { recursive: true });

  const prevDataDir = process.env.CLOUDCLI_DATA_DIR;
  const prevDbPath = process.env.DATABASE_PATH;
  const prevImDbPath = process.env.IM_DATABASE_PATH;
  const prevDisableIm = process.env.CLOUDCLI_DISABLE_IM;

  process.env.CLOUDCLI_DATA_DIR = tempRoot;
  process.env.DATABASE_PATH = path.join(tempRoot, 'auth.db');
  delete process.env.IM_DATABASE_PATH;
  delete process.env.CLOUDCLI_DISABLE_IM;

  const imDbPath = path.join(tempRoot, 'im.db');
  const credsPath = path.join(tempRoot, 'im-credentials.json');
  const realNow = Date.now.bind(Date);
  let clockOffsetMs = 0;
  t.mock.method(Date, 'now', () => realNow() + clockOffsetMs);
  let imModule: ReturnType<typeof createImChannelsModule> | null = null;

  try {
    closeConnection();
    chatRunRegistry.clearAll();
    await initializeDatabase();

    const owner = userDb.createUser('dual-hook-owner', 'hash');
    const userId = Number(owner.id);
    projectsDb.createProjectPath(workspaceSlack, 'Slack Hook Workspace');
    projectsDb.createProjectPath(workspaceWeixin, 'Weixin Hook Workspace');

    const slackBot = botsService.createBot({
      name: 'Slack Hook Bot',
      slug: 'slack-hook-bot',
      projectPath: workspaceSlack,
      defaultProvider: 'zcode',
      permissionMode: 'acceptEdits',
      soulPrompt: '负责 Slack 全链路 Hook 验收。',
    });
    const wxBot = botsService.createBot({
      name: 'Weixin Hook Bot',
      slug: 'wx-hook-bot',
      projectPath: workspaceWeixin,
      defaultProvider: 'zcode',
      permissionMode: 'acceptEdits',
      soulPrompt: '负责微信全链路 Hook 验收。',
    });

    await fsp.mkdir(path.join(workspaceSlack, '.bot'), { recursive: true });
    await fsp.mkdir(path.join(workspaceWeixin, '.bot'), { recursive: true });
    await fsp.writeFile(
      path.join(workspaceSlack, '.bot', 'MEMORY.md'),
      '# 长期记忆\n\n- SLACK_ARCH_RULE: 首轮热快照、原消息与附件绝不丢失 <!-- mem:rec_slk_1 -->\n',
      'utf8',
    );
    await fsp.writeFile(
      path.join(workspaceWeixin, '.bot', 'MEMORY.md'),
      '# 长期记忆\n\n- WX_ARCH_RULE: 微信首轮附件与热快照绝不丢失 <!-- mem:rec_wx_1 -->\n',
      'utf8',
    );

    type TurnCall = {
      botTag: 'slack' | 'weixin';
      sessionId: string;
      command: string;
      options: AnyRecord;
      aborted: boolean;
    };
    type RuntimeWriter = {
      send: (msg: unknown) => void;
      setSessionId?: (id: string) => void;
    };
    type TurnScript = (ctx: {
      call: TurnCall;
      writer: RuntimeWriter;
      signal: AbortSignal;
    }) => Promise<{ terminalStatus: 'completed' | 'interrupted' | 'failed' }>;

    const turnCalls: TurnCall[] = [];
    const activeAbortControllers = new Map<string, AbortController>();
    const nextScriptQueue: Record<'slack' | 'weixin', TurnScript[]> = {
      slack: [],
      weixin: [],
    };

    const defaultScript: TurnScript = async ({ call, writer }) => {
      const nativeId = `native-${call.sessionId}`;
      writer.setSessionId?.(nativeId);
      writer.send({
        kind: 'session_created',
        provider: 'zcode',
        sessionId: nativeId,
        newSessionId: nativeId,
      });
      (call.options.onUserInputPersisted as ((v: boolean) => void) | undefined)?.(true);
      writer.send({
        kind: 'text',
        provider: 'zcode',
        role: 'assistant',
        id: `msg-${randomUUID()}`,
        content: `ACK[${call.botTag}]: ${call.command.split('\n').slice(-2).join(' | ')}`,
        timestamp: new Date().toISOString(),
      });
      return { terminalStatus: 'completed' };
    };

    const runtimeGateway = {
      hasRuntime: () => true,
      supportsInputAcceptance: () => false,
      run: async (
        _provider: LLMProvider,
        command: string,
        options: AnyRecord,
        writer: RuntimeWriter,
      ) => {
        const sessionId = String(options.sessionId);
        const sessionRow = sessionsDb.getSessionById(sessionId);
        const botTag: 'slack' | 'weixin' = sessionRow?.bot_id === slackBot.botId ? 'slack' : 'weixin';
        const ac = new AbortController();
        activeAbortControllers.set(sessionId, ac);
        const call: TurnCall = { botTag, sessionId, command, options, aborted: false };
        turnCalls.push(call);
        const script = nextScriptQueue[botTag].shift() ?? defaultScript;
        try {
          return await script({ call, writer, signal: ac.signal });
        } finally {
          if (activeAbortControllers.get(sessionId) === ac) {
            activeAbortControllers.delete(sessionId);
          }
        }
      },
      abort: async (_provider: LLMProvider, sessionId: string) => {
        const ac = activeAbortControllers.get(sessionId);
        if (!ac) return false;
        const latest = [...turnCalls].reverse().find((c) => c.sessionId === sessionId);
        if (latest) latest.aborted = true;
        ac.abort();
        return true;
      },
      stopBackgroundTask: async () => false,
      steer: async () => false,
      askSideQuestion: async () => ({ status: 'done' as const, answer: 'btw ok' }),
      hasBackgroundWork: () => false,
      hasSessionWork: (sid: string) => activeAbortControllers.has(sid),
      isBackgroundWorkPending: () => false,
      resolveToolApproval: () => undefined,
      getPendingApprovalsForSession: () => [],
    };

    const isSessionActive = (sid: string): boolean => chatRunRegistry.getRun(sid)?.status === 'running';
    const botsRuntime = createBotsRuntime({
      isSessionBusy: isSessionActive,
      abortSessionRun: (provider, sid) => runtimeGateway.abort(provider, sid),
      apiUrl: LOCAL_TEST_API,
    });
    setBotSessionTurnHook((input) => botsRuntime.prepareSessionTurn(input));

    // --- Real Slack Adapter Hook Capture (runs full `createDefaultSlackTransport`) ---
    const slackCdnFiles = new Map<string, { content: Buffer; mimeType: string }>();
    const slackPosts: Array<{ ts: string; threadId: string; markdown: string }> = [];
    const slackEdits: Array<{ messageTs: string; markdown: string }> = [];
    const slackReactions: Array<{ op: 'add' | 'remove'; emoji: string; messageTs: string }> = [];
    let slackAdapter!: ReturnType<typeof createSlackAdapter>;

    const slackFileTransport: AttachmentTransport = async (url, _signal, headers) => {
      assert.equal(headers?.authorization, 'Bearer xoxb-dual-hook-token');
      const key = path.basename(url.pathname);
      const found = slackCdnFiles.get(key);
      if (!found) {
        const notFound = Readable.from([Buffer.from('not found')]);
        return Object.assign(notFound, {
          statusCode: 404,
          statusMessage: 'Not Found',
          headers: { 'content-type': 'text/plain' },
        }) as unknown as IncomingMessage;
      }
      const stream = Readable.from([found.content]);
      return Object.assign(stream, {
        statusCode: 200,
        statusMessage: 'OK',
        headers: {
          'content-type': found.mimeType,
          'content-length': String(found.content.length),
        },
      }) as unknown as IncomingMessage;
    };

    // --- Real Weixin Adapter Hook Capture (`@azrael/chat-adapter-weixin`) ---
    const pkg = await loadWeixinPackage();
    const aesKey = randomBytes(16);
    const encryptMedia = (id: string) => ({
      encrypt_query_param: id,
      aes_key: aesKey.toString('base64'),
    });
    const wxCdnPayloads = new Map<string, Buffer>();
    const wxInboundQueue: Array<Record<string, unknown>> = [];
    const wxSentItems: Array<{ type: number; text_item?: { text: string }; file_item?: { file_name: string } }> = [];
    let wxMsgSeq = 100;
    let wxPoll!: () => Promise<void>;
    let wxFlush!: () => Promise<void>;

    const wxFetch: typeof fetch = async (url, init) => {
      const { pathname, searchParams } = new URL(String(url));
      if (pathname.endsWith('/getupdates')) {
        const batch = wxInboundQueue.splice(0, wxInboundQueue.length);
        return Response.json({ get_updates_buf: `cursor-${wxMsgSeq}`, msgs: batch });
      }
      if (pathname.endsWith('/download')) {
        const param = searchParams.get('encrypted_query_param') ?? '';
        const plain = wxCdnPayloads.get(param) ?? Buffer.from('empty');
        const cipher = createCipheriv('aes-128-ecb', aesKey, null);
        return new Response(Buffer.concat([cipher.update(plain), cipher.final()]));
      }
      if (pathname.endsWith('/sendmessage')) {
        const parsed = JSON.parse(String(init?.body)) as {
          msg: { item_list: Array<{ type: number; text_item?: { text: string }; file_item?: { file_name: string } }> };
        };
        for (const item of parsed.msg.item_list) {
          wxSentItems.push(item);
        }
        return Response.json({ ret: 0, msgid: `wx-out-${wxSentItems.length}` });
      }
      return Response.json({ ret: 0, typing_ticket: 'typing-ok' });
    };

    imModule = createImChannelsModule({
      botsRuntime,
      runtime: runtimeGateway as never,
      installMode: 'npm',
      imDatabasePath: imDbPath,
      credentialsFilePath: credsPath,
      skipRuntimeLock: true,
      previewThrottleMs: 15,
      plainMessageDebounceMs: 600,
      plainMessageMaxWaitMs: 2000,
      interruptCooldownMs: 30,
      maxAutoInterrupts: 3,
      commandRouterDeps: {
        listProviderSkills: async () => [],
        listCustomCommands: async () => [],
        getProviderCapabilities: () => ({
          supportsCompaction: true,
          supportsContextClearing: true,
          supportsSideQuestions: true,
        }),
      },
      testAuth: async () => ({
        ok: true,
        platform: 'slack',
        workspaceId: 'T_HOOK',
        teamName: 'HookTeam',
        botUserId: 'U_BOT',
        botId: 'B_BOT',
      }),
      driverOverrides: {
        slack: {
          fileTransport: slackFileTransport,
          createAdapter: (cfg: Parameters<typeof createSlackAdapter>[0]) => {
            const mockApiCall = async (method: string, options?: Record<string, unknown>) => {
              if (method === 'auth.test') {
                return {
                  ok: true,
                  user_id: 'U_BOT',
                  bot_id: 'B_BOT',
                  team_id: 'T_HOOK',
                  user: 'cloudcli',
                  response_metadata: { scopes: ['chat:write', 'files:read', 'files:write', 'reactions:write'] },
                };
              }
              if (method === 'users.info') {
                const uid = String(options?.user ?? 'U_HOOK');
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
            adapter.postMessage = (async (threadId: string, msg: { markdown?: string }) => {
              const id = `slk-out-${slackPosts.length + 1}`;
              slackPosts.push({ ts: id, threadId, markdown: String(msg.markdown ?? '') });
              return { id, threadId, raw: {} };
            }) as typeof adapter.postMessage;
            adapter.editMessage = (async (threadId: string, messageTs: string, msg: { markdown?: string }) => {
              slackEdits.push({ messageTs, markdown: String(msg.markdown ?? '') });
              return { id: messageTs, threadId, raw: {} };
            }) as typeof adapter.editMessage;
            adapter.addReaction = (async (_threadId: string, messageTs: string, emoji: string) => {
              slackReactions.push({ op: 'add', emoji: String(emoji), messageTs });
            }) as typeof adapter.addReaction;
            adapter.removeReaction = (async (_threadId: string, messageTs: string, emoji: string) => {
              slackReactions.push({ op: 'remove', emoji: String(emoji), messageTs });
            }) as typeof adapter.removeReaction;
            slackAdapter = adapter;
            return adapter;
          },
        },
      },
      loadWeixin: async () => ({
        ...pkg,
        WeixinBatchInbox: class extends pkg.WeixinBatchInbox {
          constructor(opts: ConstructorParameters<typeof pkg.WeixinBatchInbox>[0]) {
            super({ ...opts, clock: () => Date.now() });
          }
        },
        createWeixinAdapter(opts) {
          const overrides = {
            ...opts,
            fetchFn: wxFetch,
            polling: { enabled: false },
          };
          const adapter = pkg.createWeixinAdapter(
            overrides as unknown as Parameters<typeof pkg.createWeixinAdapter>[0],
          ) as ReturnType<typeof pkg.createWeixinAdapter> & { pollOnce(): Promise<void> };
          wxPoll = () => adapter.pollOnce();
          wxFlush = () => opts.messageBatching.flushDue();
          return adapter;
        },
      }),
    });

    assert.equal((await imModule.startup()).ok, true);

    const slackCreds = imModule.credentials.saveSlackCredentials({
      botToken: 'xoxb-dual-hook-token',
      appToken: 'xapp-dual-hook-token',
      signingSecret: 'dual-hook-secret',
    });
    const slackConn = imModule.db.createConnection({
      platform: 'slack',
      displayName: 'Hook Slack',
      externalInstallationId: 'T_HOOK:A_HOOK',
      workspaceId: 'T_HOOK',
      botId: slackBot.botId,
      credentialRef: slackCreds.credentialRef,
      credentialMask: slackCreds.credentialMask,
    });
    imModule.db.createBinding({
      connectionId: slackConn.connection_id,
      workspaceId: 'T_HOOK',
      externalUserId: 'U_HOOK',
      principalUserId: userId,
      scope: 'dm_only',
    });
    await imModule.connectionManager.startConnection(slackConn.connection_id);

    const wxCreds = imModule.credentials.saveWeixinCredentials({
      accountId: 'wx_hook_acc',
      ownerId: 'wx_hook_owner',
      token: 'wx-hook-token',
      baseUrl: WEIXIN_BASE_URL,
    });
    const wxConn = imModule.db.createVerifiedOwnerConnection({
      platform: 'weixin',
      botId: wxBot.botId,
      displayName: 'Hook Weixin',
      workspaceId: 'wx_hook_acc',
      externalUserId: 'wx_hook_owner',
      principalUserId: userId,
      ...wxCreds,
    });
    await imModule.connectionManager.startConnection(wxConn.connection_id);

    const routeSlackSocket = (slackAdapter as unknown as {
      routeSocketEvent: (
        body: Record<string, unknown>,
        eventType: 'events_api' | 'slash_commands',
        ack: () => Promise<void>,
      ) => Promise<void>;
    }).routeSocketEvent.bind(slackAdapter);

    let slkTsSeq = 1700000;
    const sendSlackDmViaHook = async (
      text: string,
      files?: Array<{ name: string; content: string; mimeType?: string }>,
    ) => {
      slkTsSeq += 1;
      const ts = `${slkTsSeq}.0001`;
      const slackFiles = (files ?? []).map((f, idx) => {
        const key = `${slkTsSeq}-${idx}-${f.name}`;
        const buf = Buffer.from(f.content, 'utf8');
        slackCdnFiles.set(key, { content: buf, mimeType: f.mimeType ?? 'text/markdown' });
        return {
          id: `F_${slkTsSeq}_${idx}`,
          name: f.name,
          mimetype: f.mimeType ?? 'text/markdown',
          size: buf.length,
          url_private: `${SLACK_FILES_BASE}/${key}`,
        };
      });
      let acked = false;
      await routeSlackSocket(
        {
          event_id: `Ev_${slkTsSeq}`,
          team_id: 'T_HOOK',
          event: {
            type: 'message',
            ...(slackFiles.length > 0 ? { subtype: 'file_share', files: slackFiles } : {}),
            channel_type: 'im',
            channel: 'D_HOOK',
            user: 'U_HOOK',
            text,
            ts,
            team: 'T_HOOK',
          },
        },
        'events_api',
        async () => { acked = true; },
      );
      assert.equal(acked, true, 'Slack Socket Mode envelope must ACK after SQLite write');
    };

    const pushWxFrame = (itemList: Array<Record<string, unknown>>) => {
      wxMsgSeq += 1;
      wxInboundQueue.push({
        message_type: 1,
        from_user_id: 'wx_hook_owner',
        to_user_id: 'wx_hook_acc',
        message_id: wxMsgSeq,
        context_token: 'ctx-hook',
        item_list: itemList,
      });
    };
    const wxTexts = () => wxSentItems.filter((i) => i.type === 1).map((i) => i.text_item?.text ?? '');

    // =========================================================================
    // 1. [debounce-1] Rapid plain messages coalesce into 1 turn on both platforms
    // =========================================================================
    await sendSlackDmViaHook('列出当前目录结构');
    await new Promise((r) => setTimeout(r, 35));
    await sendSlackDmViaHook('只看 server 目录');
    assert.equal(turnCalls.filter((c) => c.botTag === 'slack').length, 0);
    await waitUntil(() => turnCalls.filter((c) => c.botTag === 'slack').length === 1, 3000, 'Slack debounce-1');
    assert.match(turnCalls.find((c) => c.botTag === 'slack')!.command, /列出当前目录结构\n只看 server 目录$/);

    pushWxFrame([{ type: 1, text_item: { text: '列出当前目录结构' } }]);
    pushWxFrame([{ type: 1, text_item: { text: '只看 server 目录' } }]);
    await wxPoll();
    assert.equal(turnCalls.filter((c) => c.botTag === 'weixin').length, 0);
    clockOffsetMs += 3100;
    await wxFlush();
    await waitUntil(() => turnCalls.filter((c) => c.botTag === 'weixin').length === 1, 3000, 'Weixin debounce-1');
    assert.match(turnCalls.find((c) => c.botTag === 'weixin')!.command, /列出当前目录结构\n只看 server 目录$/);
    await waitUntil(() => slackPosts.length >= 1 && wxTexts().length >= 1, 3000, 'debounce-1 replies');

    // =========================================================================
    // 2. [debounce-2] `!status` seals barrier, flushes plain text immediately, replies independently
    // =========================================================================
    const slkPostsBeforeD2 = slackPosts.length;
    const tStartD2 = realNow();
    await sendSlackDmViaHook('简述当前分支状态');
    await sendSlackDmViaHook('!status');
    await waitUntil(() => turnCalls.filter((c) => c.botTag === 'slack').length === 2, 3000, 'Slack barrier flush');
    assert.ok(realNow() - tStartD2 < 500, 'Command barrier must flush plain text without waiting 600ms debounce');
    await waitUntil(() => slackPosts.length >= slkPostsBeforeD2 + 2, 3000, 'Slack status + turn replies');
    assert.ok(slackPosts.slice(slkPostsBeforeD2).some((p) => p.markdown.includes('**Slack Hook Bot** 状态：')));
    assert.equal(turnCalls.filter((c) => c.botTag === 'slack')[1]!.command, '简述当前分支状态');

    const wxTextsBeforeD2 = wxTexts().length;
    pushWxFrame([{ type: 1, text_item: { text: '简述当前分支状态' } }]);
    pushWxFrame([{ type: 1, text_item: { text: '!status' } }]);
    await wxPoll();
    await waitUntil(() => turnCalls.filter((c) => c.botTag === 'weixin').length === 2, 3000, 'Weixin barrier flush');
    await waitUntil(() => wxTexts().length >= wxTextsBeforeD2 + 2, 3000, 'Weixin status + turn replies');
    assert.ok(wxTexts().slice(wxTextsBeforeD2).some((txt) => txt.includes('Weixin Hook Bot 状态：')));
    assert.equal(turnCalls.filter((c) => c.botTag === 'weixin')[1]!.command, '简述当前分支状态');

    // =========================================================================
    // 3. [file-1] Two uninstructed files -> `!status` shows 2 -> 5m reminder -> absorbed & renumbered (Slack & Weixin!)
    // =========================================================================
    await sendSlackDmViaHook('', [{ name: 'slk-spec-a.md', content: '# Slack Alpha' }]);
    await sendSlackDmViaHook('', [{ name: 'slk-spec-b.md', content: '# Slack Beta' }]);
    assert.equal(turnCalls.filter((c) => c.botTag === 'slack').length, 2, 'Slack uninstructed files must stage in awaiting_instruction');

    const slkBeforeFileStatus = slackPosts.length;
    await sendSlackDmViaHook('!status');
    await waitUntil(() => slackPosts.length > slkBeforeFileStatus, 3000, 'Slack !status awaiting count');
    assert.match(slackPosts.at(-1)!.markdown, /待补充说明文件批次：2/);

    wxCdnPayloads.set('wx-spec-a', Buffer.from('# Weixin Alpha'));
    wxCdnPayloads.set('wx-spec-b', Buffer.from('# Weixin Beta'));
    pushWxFrame([{ type: 4, file_item: { media: encryptMedia('wx-spec-a'), file_name: 'wx-spec-a.md' } }]);
    await wxPoll();
    clockOffsetMs += 3100;
    await wxFlush();
    pushWxFrame([{ type: 4, file_item: { media: encryptMedia('wx-spec-b'), file_name: 'wx-spec-b.md' } }]);
    await wxPoll();
    clockOffsetMs += 3100;
    await wxFlush();
    assert.equal(turnCalls.filter((c) => c.botTag === 'weixin').length, 2);

    const wxBeforeFileStatus = wxTexts().length;
    pushWxFrame([{ type: 1, text_item: { text: '!status' } }]);
    await wxPoll();
    await waitUntil(() => wxTexts().length > wxBeforeFileStatus, 3000, 'Weixin !status awaiting count');
    assert.match(wxTexts().at(-1)!, /待补充说明文件批次：2/);

    const slkBeforeRemind = slackPosts.length;
    const wxBeforeRemind = wxTexts().length;
    await imModule.connectionManager.stopConnection(slackConn.connection_id);
    await imModule.connectionManager.stopConnection(wxConn.connection_id);
    clockOffsetMs += 5 * 60_000 + 2_000;
    await imModule.connectionManager.startConnection(slackConn.connection_id);
    await imModule.connectionManager.startConnection(wxConn.connection_id);
    await waitUntil(
      () => slackPosts.length > slkBeforeRemind && wxTexts().length > wxBeforeRemind,
      3000,
      '5-minute file reminder on Slack & Weixin',
    );
    assert.match(slackPosts.at(-1)!.markdown, /已收到文件。你想让我怎么处理？请发一条文字说明。/);
    assert.match(wxTexts().at(-1)!, /已收到文件。你想让我怎么处理？请发一条文字说明。/);

    await sendSlackDmViaHook('对比这两个文件的核心差异');
    await waitUntil(() => turnCalls.filter((c) => c.botTag === 'slack').length === 3, 3000, 'Slack absorbed files turn');
    const slkFileTurn = turnCalls.filter((c) => c.botTag === 'slack')[2]!;
    assert.match(slkFileTurn.command, /\[文件 1\]\n\[文件 2\]\n对比这两个文件的核心差异$/);
    const slkFiles = slkFileTurn.options.files as Array<{ path: string }>;
    assert.equal(slkFiles.length, 2);
    assert.equal(await fsp.readFile(slkFiles[0]!.path, 'utf8'), '# Slack Alpha');
    assert.equal(await fsp.readFile(slkFiles[1]!.path, 'utf8'), '# Slack Beta');

    pushWxFrame([{ type: 1, text_item: { text: '对比这两个文件的核心差异' } }]);
    await wxPoll();
    clockOffsetMs += 3100;
    await wxFlush();
    await waitUntil(() => turnCalls.filter((c) => c.botTag === 'weixin').length === 3, 3000, 'Weixin absorbed files turn');
    const wxFileTurn = turnCalls.filter((c) => c.botTag === 'weixin')[2]!;
    assert.match(wxFileTurn.command, /\[文件 1\]\n\[文件 2\]\n对比这两个文件的核心差异$/);
    const wxFiles = wxFileTurn.options.files as Array<{ path: string }>;
    assert.equal(wxFiles.length, 2);
    assert.equal(await fsp.readFile(wxFiles[0]!.path, 'utf8'), '# Weixin Alpha');
    assert.equal(await fsp.readFile(wxFiles[1]!.path, 'utf8'), '# Weixin Beta');
    await waitUntil(
      () => !isSessionActive(slkFileTurn.sessionId) && !isSessionActive(wxFileTurn.sessionId),
      3000,
      'file-1 turns settled',
    );

    // =========================================================================
    // 4. [file-2] Uninstructed file staged -> `!stop` & `!new` clear state with zero leakage (Slack & Weixin)
    // =========================================================================
    await sendSlackDmViaHook('', [{ name: 'slk-drop-stop.md', content: 'drop1' }]);
    const slkBeforeStop = slackPosts.length;
    await sendSlackDmViaHook('!stop');
    await waitUntil(() => slackPosts.length > slkBeforeStop, 3000, 'Slack !stop clears awaiting');
    assert.match(slackPosts.at(-1)!.markdown, /已清除暂存的待处理文件/);

    await sendSlackDmViaHook('', [{ name: 'slk-drop-new.md', content: 'drop2' }]);
    const slkBeforeNew = slackPosts.length;
    await routeSlackSocket(
      {
        command: '/bot',
        text: 'new',
        team_id: 'T_HOOK',
        channel_id: 'D_HOOK',
        channel_name: 'directmessage',
        user_id: 'U_HOOK',
        trigger_id: 'trig-file2-new',
      },
      'slash_commands',
      async () => {},
    );
    await waitUntil(() => slackPosts.length > slkBeforeNew, 3000, 'Slack /bot new clears awaiting');
    assert.match(slackPosts.at(-1)!.markdown, /开启新会话/);

    await sendSlackDmViaHook('你好');
    await waitUntil(() => turnCalls.filter((c) => c.botTag === 'slack').length === 4, 3000, 'Slack clean turn after /bot new');
    const slkCleanAfterNew = turnCalls.filter((c) => c.botTag === 'slack')[3]!;
    assert.notEqual(slkCleanAfterNew.sessionId, slkFileTurn.sessionId);
    assert.doesNotMatch(slkCleanAfterNew.command, /\[文件/);
    assert.equal((slkCleanAfterNew.options.files as unknown[] | undefined)?.length ?? 0, 0);

    wxCdnPayloads.set('wx-drop-new', Buffer.from('wx-drop'));
    pushWxFrame([{ type: 4, file_item: { media: encryptMedia('wx-drop-new'), file_name: 'wx-drop.md' } }]);
    await wxPoll();
    clockOffsetMs += 3100;
    await wxFlush();
    const wxBeforeNew = wxTexts().length;
    pushWxFrame([{ type: 1, text_item: { text: '!new' } }]);
    await wxPoll();
    await waitUntil(() => wxTexts().length > wxBeforeNew, 3000, 'Weixin !new clears awaiting');
    assert.match(wxTexts().at(-1)!, /开启新会话/);
    pushWxFrame([{ type: 1, text_item: { text: '你好' } }]);
    await wxPoll();
    clockOffsetMs += 3100;
    await wxFlush();
    await waitUntil(() => turnCalls.filter((c) => c.botTag === 'weixin').length === 4, 3000, 'Weixin clean turn after !new');
    const wxCleanAfterNew = turnCalls.filter((c) => c.botTag === 'weixin')[3]!;
    assert.notEqual(wxCleanAfterNew.sessionId, wxFileTurn.sessionId);
    assert.doesNotMatch(wxCleanAfterNew.command, /\[文件/);
    assert.equal((wxCleanAfterNew.options.files as unknown[] | undefined)?.length ?? 0, 0);
    await waitUntil(
      () => !isSessionActive(slkCleanAfterNew.sessionId) && !isSessionActive(wxCleanAfterNew.sessionId),
      3000,
      'file-2 turns settled',
    );

    // =========================================================================
    // 5. [interrupt-1] Cold-start unpersisted turn superseded -> requeues text, attachments & Bot warm snapshot
    // =========================================================================
    const slkBeforeColdNew = slackPosts.length;
    await sendSlackDmViaHook('!new');
    await waitUntil(() => slackPosts.length > slkBeforeColdNew, 3000, 'Slack !new before interrupt-1');
    const wxBeforeColdNew = wxTexts().length;
    pushWxFrame([{ type: 1, text_item: { text: '!new' } }]);
    await wxPoll();
    await waitUntil(() => wxTexts().length > wxBeforeColdNew, 3000, 'Weixin !new before interrupt-1');

    let slkColdEntered = false;
    nextScriptQueue.slack.push(async ({ call, writer, signal }) => {
      const nativeId = `native-cold-${call.sessionId}`;
      writer.setSessionId?.(nativeId);
      writer.send({ kind: 'session_created', provider: 'zcode', sessionId: nativeId, newSessionId: nativeId });
      slkColdEntered = true;
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { terminalStatus: 'interrupted' };
    });

    let wxColdEntered = false;
    nextScriptQueue.weixin.push(async ({ call, writer, signal }) => {
      const nativeId = `native-cold-${call.sessionId}`;
      writer.setSessionId?.(nativeId);
      writer.send({ kind: 'session_created', provider: 'zcode', sessionId: nativeId, newSessionId: nativeId });
      wxColdEntered = true;
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { terminalStatus: 'interrupted' };
    });

    const slkTurnsBeforeI1 = turnCalls.filter((c) => c.botTag === 'slack').length;
    await sendSlackDmViaHook('分析项目模块职责', [{ name: 'slk-cold-1.md', content: 'slk-cold-1' }]);
    await waitUntil(() => slkColdEntered, 3000, 'Slack cold turn entered');
    await new Promise((r) => setTimeout(r, 45));
    await sendSlackDmViaHook('只看 im-channels 模块', [{ name: 'slk-cold-2.md', content: 'slk-cold-2' }]);
    await waitUntil(() => turnCalls.filter((c) => c.botTag === 'slack').length === slkTurnsBeforeI1 + 2, 3000, 'Slack cold coalesced turn');
    const slkMergedCold = turnCalls.filter((c) => c.botTag === 'slack').at(-1)!;
    assert.match(slkMergedCold.command, /\[CloudCLI Bot Context .*mode=interactive\]/);
    assert.match(slkMergedCold.command, /SLACK_ARCH_RULE/);
    assert.match(slkMergedCold.command, /分析项目模块职责\n\[文件 1\]\n只看 im-channels 模块\n\[文件 2\]$/);
    assert.equal((slkMergedCold.options.files as unknown[]).length, 2);
    assert.equal(slackPosts.some((p) => p.markdown.includes('当前回合已中止')), false);

    wxCdnPayloads.set('wx-cold-1', Buffer.from('wx-cold-1'));
    wxCdnPayloads.set('wx-cold-2', Buffer.from('wx-cold-2'));
    const wxTurnsBeforeI1 = turnCalls.filter((c) => c.botTag === 'weixin').length;
    pushWxFrame([
      { type: 1, text_item: { text: '分析项目模块职责' } },
      { type: 4, file_item: { media: encryptMedia('wx-cold-1'), file_name: 'wx-cold-1.md' } },
    ]);
    await wxPoll();
    clockOffsetMs += 3100;
    await wxFlush();
    await waitUntil(() => wxColdEntered, 3000, 'Weixin cold turn entered');
    await new Promise((r) => setTimeout(r, 45));
    pushWxFrame([
      { type: 1, text_item: { text: '只看 im-channels 模块' } },
      { type: 4, file_item: { media: encryptMedia('wx-cold-2'), file_name: 'wx-cold-2.md' } },
    ]);
    await wxPoll();
    clockOffsetMs += 3100;
    await wxFlush();
    await waitUntil(() => turnCalls.filter((c) => c.botTag === 'weixin').length === wxTurnsBeforeI1 + 2, 3000, 'Weixin cold coalesced turn');
    const wxMergedCold = turnCalls.filter((c) => c.botTag === 'weixin').at(-1)!;
    assert.match(wxMergedCold.command, /\[CloudCLI Bot Context .*mode=interactive\]/);
    assert.match(wxMergedCold.command, /WX_ARCH_RULE/);
    assert.match(wxMergedCold.command, /分析项目模块职责\n\[文件 1\]\n只看 im-channels 模块\n\[文件 2\]$/);
    assert.equal((wxMergedCold.options.files as unknown[]).length, 2);
    assert.equal(wxTexts().some((t) => t.includes('当前回合已中止')), false);
    await waitUntil(
      () => !isSessionActive(slkMergedCold.sessionId) && !isSessionActive(wxMergedCold.sessionId),
      3000,
      'interrupt-1 settled',
    );

    // =========================================================================
    // 6. [interrupt-2] Warm persisted thinking turn superseded -> silent abort, NO duplicate prompt
    // =========================================================================
    let slkThinkingReady = false;
    nextScriptQueue.slack.push(async ({ call, writer, signal }) => {
      (call.options.onUserInputPersisted as ((v: boolean) => void) | undefined)?.(true);
      writer.send({ kind: 'stream_delta', provider: 'zcode', content: '正在撰写 1000 字队列背压分析...' });
      slkThinkingReady = true;
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { terminalStatus: 'interrupted' };
    });

    const slkTurnsBeforeI2 = turnCalls.filter((c) => c.botTag === 'slack').length;
    await sendSlackDmViaHook('写一段 1000 字的队列背压分析，不要调用任何工具');
    await waitUntil(
      () => slkThinkingReady && slackPosts.some((p) => p.markdown.includes('正在撰写 1000 字')),
      3000,
      'Slack streaming preview emitted',
    );
    await new Promise((r) => setTimeout(r, 45));
    await sendSlackDmViaHook('改成只列 3 点摘要');
    await waitUntil(() => turnCalls.filter((c) => c.botTag === 'slack').length === slkTurnsBeforeI2 + 2, 3000, 'Slack persisted supersede');
    const slkWarmFollowup = turnCalls.filter((c) => c.botTag === 'slack').at(-1)!;
    assert.equal(slkWarmFollowup.command, '改成只列 3 点摘要');
    assert.ok(slackEdits.some((e) => e.markdown.includes('收到新补充，正在重新思考')));
    assert.equal(slackPosts.some((p) => p.markdown.includes('当前回合已中止')), false);

    let wxThinkingReady = false;
    nextScriptQueue.weixin.push(async ({ call, writer, signal }) => {
      (call.options.onUserInputPersisted as ((v: boolean) => void) | undefined)?.(true);
      writer.send({ kind: 'stream_delta', provider: 'zcode', content: '微信思考中...' });
      wxThinkingReady = true;
      await new Promise<void>((resolve) => {
        if (signal.aborted) resolve();
        else signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return { terminalStatus: 'interrupted' };
    });
    const wxTurnsBeforeI2 = turnCalls.filter((c) => c.botTag === 'weixin').length;
    pushWxFrame([{ type: 1, text_item: { text: '写一段 1000 字的队列背压分析，不要调用任何工具' } }]);
    await wxPoll();
    clockOffsetMs += 3100;
    await wxFlush();
    await waitUntil(() => wxThinkingReady, 3000, 'Weixin thinking ready');
    await new Promise((r) => setTimeout(r, 45));
    pushWxFrame([{ type: 1, text_item: { text: '改成只列 3 点摘要' } }]);
    await wxPoll();
    clockOffsetMs += 3100;
    await wxFlush();
    await waitUntil(() => turnCalls.filter((c) => c.botTag === 'weixin').length === wxTurnsBeforeI2 + 2, 3000, 'Weixin persisted supersede');
    const wxWarmFollowup = turnCalls.filter((c) => c.botTag === 'weixin').at(-1)!;
    assert.equal(wxWarmFollowup.command, '改成只列 3 点摘要');
    assert.equal(wxTexts().some((t) => t.includes('当前回合已中止')), false);
    await waitUntil(
      () => !isSessionActive(slkWarmFollowup.sessionId) && !isSessionActive(wxWarmFollowup.sessionId),
      3000,
      'interrupt-2 settled',
    );

    // =========================================================================
    // 7. [tool-1] Tool-phase turn NOT interrupted; single queued notice; supplements coalesce after completion
    // =========================================================================
    let slkInTool = false;
    let releaseSlkTool!: () => void;
    nextScriptQueue.slack.push(async ({ call, writer }) => {
      (call.options.onUserInputPersisted as ((v: boolean) => void) | undefined)?.(true);
      writer.send({ kind: 'tool_use', provider: 'zcode', toolId: 'tu-slk-1', toolName: 'Grep', input: { pattern: 'requeueSupersededInbox' } });
      slkInTool = true;
      await new Promise<void>((resolve) => { releaseSlkTool = resolve; });
      writer.send({ kind: 'text', provider: 'zcode', role: 'assistant', id: 'slk-tool-done', content: '已完成 requeueSupersededInbox 检索。' });
      return { terminalStatus: 'completed' };
    });

    const slkPostsBeforeT1 = slackPosts.length;
    const slkTurnsBeforeT1 = turnCalls.filter((c) => c.botTag === 'slack').length;
    await sendSlackDmViaHook('搜索代码库里 requeueSupersededInbox 的定义与调用点');
    await waitUntil(() => slkInTool, 3000, 'Slack tool phase');
    await sendSlackDmViaHook('顺便看下对应单测');
    await sendSlackDmViaHook('用简短列表汇总');
    await waitUntil(
      () => slackPosts.slice(slkPostsBeforeT1).some((p) => p.markdown.includes('已收到补充，当前操作完成后一起处理。')),
      3000,
      'Slack single queued notice',
    );
    assert.equal(turnCalls.filter((c) => c.botTag === 'slack')[slkTurnsBeforeT1]!.aborted, false);
    assert.equal(
      slackPosts.slice(slkPostsBeforeT1).filter((p) => p.markdown.includes('已收到补充，当前操作完成后一起处理。')).length,
      1,
    );
    releaseSlkTool();
    await waitUntil(() => turnCalls.filter((c) => c.botTag === 'slack').length === slkTurnsBeforeT1 + 2, 3000, 'Slack post-tool coalesced turn');
    assert.equal(turnCalls.filter((c) => c.botTag === 'slack').at(-1)!.command, '顺便看下对应单测\n用简短列表汇总');
    await waitUntil(() => slackPosts.some((p) => p.markdown.includes('用简短列表汇总')), 3000, 'Slack post-tool final reply');

    let wxInTool = false;
    let releaseWxTool!: () => void;
    nextScriptQueue.weixin.push(async ({ call, writer }) => {
      (call.options.onUserInputPersisted as ((v: boolean) => void) | undefined)?.(true);
      writer.send({
        kind: 'text',
        provider: 'zcode',
        role: 'assistant',
        id: 'wx-pre-tool-prose',
        content: '我先在服务端代码中检索 requeueSupersededInbox 的全部定义与调用位置。',
      });
      writer.send({ kind: 'tool_use', provider: 'zcode', toolId: 'tu-wx-1', toolName: 'Grep', input: { pattern: 'requeueSupersededInbox' } });
      wxInTool = true;
      await new Promise<void>((resolve) => { releaseWxTool = resolve; });
      writer.send({ kind: 'text', provider: 'zcode', role: 'assistant', id: 'wx-tool-done', content: '微信端检索完毕。' });
      return { terminalStatus: 'completed' };
    });

    const wxTextsBeforeT1 = wxTexts().length;
    const wxTurnsBeforeT1 = turnCalls.filter((c) => c.botTag === 'weixin').length;
    pushWxFrame([{ type: 1, text_item: { text: '搜索代码库里 requeueSupersededInbox 的定义与调用点' } }]);
    await wxPoll();
    clockOffsetMs += 3100;
    await wxFlush();
    await waitUntil(
      () => wxInTool && wxTexts().slice(wxTextsBeforeT1).some((txt) => txt.includes('我先在服务端代码中检索')),
      3000,
      'Weixin progress:0 barrier flush',
    );
    pushWxFrame([{ type: 1, text_item: { text: '顺便看下对应单测' } }]);
    await wxPoll();
    clockOffsetMs += 3100;
    await wxFlush();
    pushWxFrame([{ type: 1, text_item: { text: '用简短列表汇总' } }]);
    await wxPoll();
    clockOffsetMs += 3100;
    await wxFlush();
    await waitUntil(
      () => wxTexts().slice(wxTextsBeforeT1).some((txt) => txt.includes('已收到补充，当前操作完成后一起处理。')),
      3000,
      'Weixin single queued notice',
    );
    assert.equal(turnCalls.filter((c) => c.botTag === 'weixin')[wxTurnsBeforeT1]!.aborted, false);
    assert.equal(
      wxTexts().slice(wxTextsBeforeT1).filter((txt) => txt.includes('已收到补充，当前操作完成后一起处理。')).length,
      1,
    );
    releaseWxTool();
    await waitUntil(() => turnCalls.filter((c) => c.botTag === 'weixin').length === wxTurnsBeforeT1 + 2, 3000, 'Weixin post-tool coalesced turn');
    assert.equal(turnCalls.filter((c) => c.botTag === 'weixin').at(-1)!.command, '顺便看下对应单测\n用简短列表汇总');
    await waitUntil(() => wxTexts().some((txt) => txt.includes('用简短列表汇总')), 3000, 'Weixin post-tool final reply');

    // Verify zero unsettled or failed inbox/outbox rows remain in SQLite im.db
    const rawImDb = new Database(imDbPath, { readonly: true });
    const unsettled = rawImDb
      .prepare(`SELECT COUNT(*) AS cnt FROM im_inbox WHERE status NOT IN ('completed', 'merged', 'superseded', 'cancelled')`)
      .get() as { cnt: number };
    assert.equal(unsettled.cnt, 0, 'all im_inbox rows must settle cleanly');
    rawImDb.close();
    assert.equal(imModule.db.listIssuesByConnectionId(slackConn.connection_id).failedOutbox.length, 0);
    assert.equal(imModule.db.listIssuesByConnectionId(wxConn.connection_id).failedOutbox.length, 0);
    assert.ok(slackReactions.some((r) => r.op === 'add' && r.emoji === 'eyes'));

    await imModule.shutdown();
    imModule = null;
  } finally {
    await imModule?.shutdown().catch(() => undefined);
    setBotSessionTurnHook(null);
    chatRunRegistry.clearAll();
    closeConnection();
    if (prevDataDir === undefined) delete process.env.CLOUDCLI_DATA_DIR;
    else process.env.CLOUDCLI_DATA_DIR = prevDataDir;
    if (prevDbPath === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = prevDbPath;
    if (prevImDbPath === undefined) delete process.env.IM_DATABASE_PATH;
    else process.env.IM_DATABASE_PATH = prevImDbPath;
    if (prevDisableIm === undefined) delete process.env.CLOUDCLI_DISABLE_IM;
    else process.env.CLOUDCLI_DISABLE_IM = prevDisableIm;
    await fsp.rm(tempRoot, { recursive: true, force: true });
  }
});
