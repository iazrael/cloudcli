/** Thin host boundary for the optional standalone Chat SDK Weixin package. No iLink protocol lives here. */
import { chmodSync, mkdirSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';

import type { WeixinBatchInbox, WeixinAdapter, OrderedReceipt } from '@azrael/chat-adapter-weixin';
import { Chat, type Adapter } from 'chat';

import type { WeixinCredentials } from '@/shared/index.js';
import type { ImConnectionRow, ImConnectionStatus, ImInboundEvent } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import type { ImDatabaseService } from './im-database.service.js';
import type {
  ImPlatformCapabilities,
  ImPlatformDriver,
  ImPlatformTransport,
} from './im-platform-registry.service.js';
import { readWeixinBatch, weixinReplyParts } from './im-weixin-media.service.js';
import { SqliteImStateAdapter } from './im-state-adapter.service.js';

type LoginOptions = {
  bindOwnerMode: 'self';
  signal: AbortSignal;
  verifyPin?: boolean;
  onQRCode: (content: string) => void | Promise<void>;
  onRealNameQRCode?: (content: string, signal: AbortSignal) => void | Promise<void>;
  onStatus?: (status: string) => void | Promise<void>;
  onVerifyCode: (request: {retry: boolean; signal: AbortSignal}) => string | Promise<string>;
};
type Peer = {accountId: string; userId: string};
type WxAdapter = Adapter<Peer, unknown> & {
  postOrdered: WeixinAdapter['postOrdered'];
  postText(threadId: string, text: string, options: {sendId: string}): Promise<{id: string}>;
  disconnect(): Promise<void>;
  startTyping?(threadId: string): Promise<void>;
  stopTyping?(threadId: string): Promise<void>;
};
type WxModule = {
  WeixinBatchInbox: typeof WeixinBatchInbox;
  ILINK_PROTOCOL_VERSION: string;
  startWeixinLogin(options: LoginOptions): Promise<{accountId: string; token: string; baseUrl: string; userId?: string}>;
  createWeixinAdapter(options: {
    accountId: string; ownerId: string; token: string; baseUrl: string; mediaEnabled: true;
    messageBatching: WeixinBatchInbox;
    orderedSending: {bindingVersion:string};
    onConnectionState(state: {status: string}): void;
  }): WxAdapter;
  decodeThreadId(threadId: string): Peer;
  markdownToPlainText(text: string): string;
};

/**
 * Fixed-name ESM load at first use only. Never install or fetch packages at runtime.
 *
 * Consumers: `im-weixin-login.service.ts`, `im-weixin-transport.service.ts`, and IM e2e tests.
 */
export async function loadWeixinPackage(): Promise<WxModule> {
  const packageName: string = '@azrael/chat-adapter-weixin';
  let pkg: Partial<WxModule>;
  try { pkg = await import(packageName); } catch {
    throw new AppError('微信适配器未安装或加载失败。', {code: 'IM_WEIXIN_PACKAGE_UNAVAILABLE', statusCode: 503});
  }
  if (pkg.ILINK_PROTOCOL_VERSION !== '3.0.0-beta-1' || typeof pkg.createWeixinAdapter !== 'function'
    || typeof pkg.startWeixinLogin !== 'function' || typeof pkg.decodeThreadId !== 'function'
    || typeof pkg.WeixinBatchInbox !== 'function' || typeof pkg.markdownToPlainText !== 'function') {
    throw new AppError('微信适配器版本不兼容。', {code: 'IM_WEIXIN_PACKAGE_INCOMPATIBLE', statusCode: 503});
  }
  return pkg as WxModule;
}

type LegacyWeixinOutboxLookup =
  | { kind: 'none' }
  | { kind: 'missing' }
  | { kind: 'ok'; inboxId: string; attachments: Array<{ filename: string; data: string; mimeType: string }> };

/**
 * Isolated pre-upgrade compatibility shim for pending `final:weixin-files` outbox rows
 * whose attachments were stored in `conn:<id>:wx-out` before outbound snapshots moved
 * to `conn:<id>:im-out`. Ordinary text/tool rows never enter this path.
 * Exit plan: removable once no unsettled `final:weixin-files` rows exist after one
 * retention window (7 days).
 */
function resolveLegacyWeixinOutboxAttachments(
  db: ImDatabaseService,
  connectionId: string,
  sendId: string,
): LegacyWeixinOutboxLookup {
  const outboxRow = db.getOutboxById(sendId);
  if (outboxRow?.segment_key !== 'final:weixin-files') {
    return { kind: 'none' };
  }
  const legacyRaw = db.sdkStateGet('conn:' + connectionId + ':wx-out', outboxRow.inbox_id);
  if (legacyRaw === null) {
    return { kind: 'missing' };
  }
  try {
    const parsed: unknown = JSON.parse(legacyRaw);
    if (!Array.isArray(parsed)) {
      return { kind: 'missing' };
    }
    return {
      kind: 'ok',
      inboxId: outboxRow.inbox_id,
      attachments: parsed as Array<{ filename: string; data: string; mimeType: string }>,
    };
  } catch {
    return { kind: 'missing' };
  }
}

/**
 * Creates one self-only DM transport for the connection manager. The host owns inbox and outbox durability.
 *
 * Consumers: `im-connection-manager.service.ts`.
 */
export async function createWeixinTransport(input: {
  connection: ImConnectionRow; credentials: WeixinCredentials; db: ImDatabaseService;
  onInbound(event: ImInboundEvent): Promise<{ accepted: boolean; reason?: string } | void>;
  onUnexpectedDisconnect?: () => void;
  load?: typeof loadWeixinPackage;
}): Promise<ImPlatformTransport> {
  const { connection, credentials, db } = input;
  if (!credentials.ownerId || credentials.accountId !== connection.workspace_id
    || credentials.accountId !== connection.external_installation_id) {
    throw new AppError('微信连接与已验证身份不一致。', {code:'IM_WEIXIN_ACCOUNT_MISMATCH',statusCode:409});
  }
  const pkg = await (input.load ?? loadWeixinPackage)();
  db.ensurePrivateDatabasePermissions();
  let stopped = false;
  const isCurrent = () => {
    const current = db.getConnectionById(connection.connection_id);
    return !stopped && current?.enabled === 1 && current.credential_ref === connection.credential_ref;
  };
  const { accountId, ownerId } = credentials;
  const connectionId = connection.connection_id;
  const binding = db.findActiveBinding(connectionId, accountId, ownerId);
  if (!binding) throw new Error('Weixin owner binding unavailable.');
  const bindingVersion = binding.binding_id + ':' + connection.credential_ref;
  const bindingFor = (threadId: string) => {
    const peer = pkg.decodeThreadId(threadId);
    if (!isCurrent() || peer.accountId !== accountId || peer.userId !== ownerId) return null;
    return db.findActiveBinding(connectionId, accountId, ownerId)?.binding_id === binding.binding_id ? bindingVersion : null;
  };
  const batchPath = db.resolveConnectionSidecarDbPath('weixin', connectionId);
  if (batchPath !== ':memory:') mkdirSync(dirname(batchPath), {recursive:true,mode:0o700});
  const { DatabaseSync } = await import('node:sqlite');
  const storage = new DatabaseSync(batchPath);
  try {
    if (batchPath !== ':memory:') chmodSync(batchPath, 0o600);
    type Payload = Awaited<ReturnType<typeof readWeixinBatch>>;
    type InboundOwnership = {
      bindingVersion: string;
      configVersion: number;
      conversationId: string | null;
      sessionId: string | null;
      resetEpoch: string;
    };
    type CachedInboundPayload = Payload & {
      owner?: InboundOwnership;
    };
    const readOwnership = (threadId: string): InboundOwnership | null => {
      const currentBinding = bindingFor(threadId);
      const currentConn = db.getConnectionById(connectionId);
      if (!currentBinding || !currentConn) return null;
      const canonicalThreadKey = `dm:${accountId}:${threadId}:${ownerId}`;
      const existingConv = db.getConversationByKey(connectionId, canonicalThreadKey);
      const activeConv = existingConv?.status === 'active' ? existingConv : null;
      return {
        bindingVersion: currentBinding,
        configVersion: currentConn.config_version,
        conversationId: activeConv?.conversation_id ?? null,
        sessionId: activeConv?.session_id ?? null,
        resetEpoch: db.getInboundResetEpoch(connectionId, canonicalThreadKey),
      };
    };
    const sameOwnership = (a: InboundOwnership | undefined, b: InboundOwnership | null): boolean => Boolean(
      a && b
      && a.bindingVersion === b.bindingVersion
      && a.configVersion === b.configVersion
      && a.conversationId === b.conversationId
      && a.sessionId === b.sessionId
      && a.resetEpoch === b.resetEpoch,
    );
    const inbox: WeixinBatchInbox = new pkg.WeixinBatchInbox({
      db:storage, accountId, bindingFor,
      debounceMs: 3000, maxWaitMs: 8000,
      isCommand: text => /^\s*[!/]/u.test(text),
      async receive(batch) {
        const {threadId, id:eventId} = batch;
        if (batch.command) {
          // Command batches carry text only; media/ASR handling does not apply.
          if (!batch.text) return;
          await batch.assertAuthorized();
          if (bindingFor(threadId) !== batch.bindingVersion) throw new Error('Weixin binding changed');
          await input.onInbound({connectionId,platform:'weixin',workspaceId:accountId,
            externalUserId:ownerId,channelId:threadId,eventId,messageTs:eventId,replyThreadTs:null,
            isDM:true,isSelf:false,isSystemChange:false,text:batch.text});
          console.info('[ImWeixinTransport] Inbound command', { at: new Date().toISOString() });
          return;
        }
        const startOwner = readOwnership(threadId);
        if (!startOwner || startOwner.bindingVersion !== batch.bindingVersion) {
          throw new Error('Weixin binding changed');
        }
        const cachedRaw = db.getInboundMediaSnapshot(connectionId, eventId);
        let cachedPayload: CachedInboundPayload | null = null;
        if (cachedRaw) {
          try {
            const parsed = JSON.parse(cachedRaw) as CachedInboundPayload;
            if (!sameOwnership(parsed.owner, startOwner)) {
              // Ownership changed (reset / session switch / config change) before cache replay:
              // discard stale cache and drop this pre-change batch without re-reading or re-attributing files.
              db.deleteInboundMediaSnapshot(connectionId, eventId);
              return;
            }
            cachedPayload = parsed;
          } catch {
            db.deleteInboundMediaSnapshot(connectionId, eventId);
            return;
          }
        }
        const payload: CachedInboundPayload = cachedPayload ?? await readWeixinBatch(batch, inbox);
        await batch.assertAuthorized();
        const afterOwner = readOwnership(threadId);
        if (!afterOwner || afterOwner.bindingVersion !== batch.bindingVersion) {
          throw new Error('Weixin binding changed');
        }
        if (!sameOwnership(startOwner, afterOwner)) {
          // A reset, session switch, or config change happened during async media reading or replay.
          // Drop the pre-change batch instead of re-attributing old files to the new session/config.
          if (cachedPayload) {
            db.deleteInboundMediaSnapshot(connectionId, eventId);
          }
          return;
        }
        const hasInstruction = Boolean(batch.text.trim() || payload.source === 'local_asr');
        const hasFileAttachment = batch.events.some(
          (event) => event.attachments.some((a) => a.type === 'file' && a.ref),
        );
        const {text,source,attachments} = payload;
        if (!text && attachments.length === 0) return;
        // Keep attachment paths stable across queue backpressure and crash replay.
        if (!cachedPayload && attachments.length) {
          payload.owner = afterOwner;
          db.saveInboundMediaSnapshot(connectionId, eventId, JSON.stringify(payload));
        }
        await input.onInbound({
          connectionId,
          platform: 'weixin',
          workspaceId: accountId,
          externalUserId: ownerId,
          channelId: threadId,
          eventId,
          messageTs: eventId,
          replyThreadTs: null,
          isDM: true,
          isSelf: false,
          isSystemChange: false,
          text,
          hasInstruction,
          hasFileAttachment,
          attachmentCount: attachments.length,
        });
        if (hasInstruction || !hasFileAttachment) {
          console.info('[ImWeixinTransport] Inbound text', { source, at: new Date().toISOString() });
        }
      },
    });
    inbox.purgeTerminal(Date.now());
    const adapter = pkg.createWeixinAdapter({
      ...credentials, mediaEnabled: true, messageBatching:inbox,
      orderedSending: { bindingVersion },
      onConnectionState({status}) {
        if (!db.isHealthy() || !isCurrent()) return;
        if (status === 'disconnected') {
          console.warn('[ImWeixinTransport] Weixin connection disconnected unexpectedly:', {
            connectionId: connection.connection_id,
          });
          db.setConnectionStatus(connection.connection_id, 'error', '微信连接已断开，请重新启用或重新授权。');
          input.onUnexpectedDisconnect?.();
          return;
        }
        const mapped: ImConnectionStatus = status === 'connected' ? 'connected'
          : status === 'connecting' || status === 'retrying' ? 'connecting'
          : status === 'reauthorization-required' ? 'error' : 'disconnected';
        db.setConnectionStatus(connection.connection_id,mapped,status === 'reauthorization-required' ? '请重新授权微信。' : null);
      },
    });
    const chat = new Chat({userName:'cloudcli',adapters:{weixin:adapter},state:new SqliteImStateAdapter(db,connection.connection_id)});
    const cleanup = setInterval(() => {
      try { inbox.purgeTerminal(Date.now()); }
      catch { console.warn('[IM] Could not clean delivered Weixin batches.'); }
    }, 60000);
    cleanup.unref();
    const close = async () => {
      if (stopped) return;
      stopped = true;
      clearInterval(cleanup);
      try { await adapter.disconnect(); }
      finally {
        try { await chat.shutdown(); }
        finally { storage.close(); }
      }
    };
    return {
      media:{image:'native',video:'native',file:'file'},
      maxFileBytes:8 * 1024 * 1024,
      imageFormats:['png','jpeg','webp'],
      videoFormats:['mp4'],
      async start() { try { await chat.initialize(); } catch (e) { await close(); throw e; } },
      stop:close,
      async startTyping(channelId) {
        if (!isCurrent() || typeof adapter.startTyping !== 'function') return;
        try { await adapter.startTyping(channelId); } catch { console.warn('[IM] Weixin adapter could not start typing indicator.'); }
      },
      async stopTyping(channelId) {
        if (!isCurrent() || typeof adapter.stopTyping !== 'function') return;
        try { await adapter.stopTyping(channelId); } catch { console.warn('[IM] Weixin adapter could not stop typing indicator.'); }
      },
      async editMessage() {return {ok:false,rateLimited:false,permanent:true,error:'微信不支持编辑消息。'};},
      async postMessage({channelId,threadTs,markdown,sendId,attachment}) {
        if (!sendId || threadTs || !isCurrent()) return {ok:false,rateLimited:false,permanent:true,error:'无效的微信出件。'};
        let stagedAttachments: Array<{ filename: string; data: string; mimeType: string }> | undefined;
        let legacyOutboxInboxId: string | null = null;
        if (attachment) {
          stagedAttachments = [{
            filename: attachment.filename,
            data: attachment.data,
            mimeType: attachment.mimeType === 'image/gif' ? 'application/octet-stream' : attachment.mimeType,
          }];
        } else {
          const legacy = resolveLegacyWeixinOutboxAttachments(db, connectionId, sendId);
          if (legacy.kind === 'missing') {
            return {ok:false,rateLimited:false,permanent:true,error:'微信附件不可用。'};
          }
          if (legacy.kind === 'ok') {
            stagedAttachments = legacy.attachments;
            legacyOutboxInboxId = legacy.inboxId;
          }
        }
        let parts;
        try {
          if (!bindingFor(channelId)) throw new Error('Invalid peer');
          parts = weixinReplyParts(markdown,pkg.markdownToPlainText,stagedAttachments);
        } catch {return {ok:false,rateLimited:false,permanent:true,error:'微信收件人或内容无效。'};}
        if (!parts.length) return {ok:false,rateLimited:false,permanent:true,error:'微信回复内容为空。'};
        try {
          if (parts.length === 1 && parts[0].text) {
            const result = await adapter.postText(channelId,parts[0].text,{sendId});
            if (legacyOutboxInboxId) {
              db.sdkStateDelete('conn:' + connectionId + ':wx-out', legacyOutboxInboxId);
            }
            return {ok:true,messageTs:result.id};
          }
          const receipt = await adapter.postOrdered(channelId,parts,{sendId});
          if (legacyOutboxInboxId) {
            db.sdkStateDelete('conn:' + connectionId + ':wx-out', legacyOutboxInboxId);
          }
          const last = receipt.parts.at(-1);
          return {ok:true,messageTs:last?.messageId ?? last?.clientId ?? sendId};
        } catch (e) {
          const error = e as {name?:string;message?:string;outcome?:string;acceptedSegments?:number;receipt?:OrderedReceipt} | null;
          // Errors thrown by adapter pre-flight checks occur strictly before any HTTP sendMessage call.
          if (error?.name === 'ValidationError') {
            return {ok:false,rateLimited:false,permanent:true,error:'微信会话上下文不可用或内容无效，请重新发消息后再试。'};
          }
          if (typeof error?.message === 'string' && /^(WeixinAdapter is not initialized|Weixin session stale|Weixin connection lease lost)/.test(error.message)) {
            return {ok:false,rateLimited:false,permanent:false,error:'微信连接暂不可用，请检查连接状态或重新授权。'};
          }
          const receipt = error?.receipt;
          if (receipt?.sendId === sendId && receipt.threadId === channelId
            && receipt.parts.some(part => part.status === 'not-attempted')
            && receipt.parts.every(part => part.status === 'accepted' || part.status === 'not-attempted')) {
            return {ok:false,rateLimited:false,permanent:false,error:'微信上传中断，将从未投递的部分继续。'};
          }
          // Unknown exceptions after entering the send path cannot prove that no segment was accepted.
          const rejected = error?.outcome === 'rejected' && error.acceptedSegments === 0;
          return {ok:false,rateLimited:false,permanent:rejected,uncertain:!rejected,
            error:rejected?'微信拒绝了此次发送。':'微信投递结果未知，需核对，不自动重发。'};
        }
      },
    };
  } catch (error) {
    storage.close();
    throw error;
  }
}

const WEIXIN_CAPABILITIES: ImPlatformCapabilities = {
  reactions: false,
  streamingPreview: false,
  progressOnBarrier: true,
  typingIndicator: true,
  finalReplyChunking: 'transport',
  ingressDebounce: 'transport',
  inboundBackpressure: 'throw_to_retry',
  uncertainOnMidSendCrash: true,
  releaseSdkLockOnStartup: true,
  reportsConnectedAsync: true,
  accessPolicy: 'installation_owner_only',
  identityManagement: 'verified_login_only',
};

export type WeixinDriverOverrides = {
  loadWeixin?: typeof loadWeixinPackage;
};

/**
 * Weixin platform driver registered in `im-platform-registry.service.ts`.
 * Consumers: `im-platform-registry.service.ts`.
 */
export const weixinPlatformDriver: ImPlatformDriver = {
  platform: 'weixin',
  displayName: '微信',
  capabilities: WEIXIN_CAPABILITIES,
  createTransport({ connection, credentials, db, onInbound, onUnexpectedDisconnect, overrides }) {
    const load = (overrides as WeixinDriverOverrides | undefined)?.loadWeixin;
    return createWeixinTransport({
      connection,
      credentials: credentials.resolveWeixinCredentials(connection.credential_ref),
      db,
      onInbound,
      onUnexpectedDisconnect,
      load,
    });
  },
  formatStartError(error) {
    return error instanceof AppError ? error.message : '微信连接启动失败。';
  },
  testConnection(connection) {
    return Promise.resolve({
      ok: connection.status === 'connected',
      platform: 'weixin',
      workspaceId: connection.workspace_id,
    });
  },
  loadInboundAttachments(db, connectionId, sourceKeys, maxAttachments) {
    return db.loadInboundAttachments(connectionId, sourceKeys, maxAttachments);
  },
  cleanupConnectionStorage(db, connectionId) {
    const batchPath = db.resolveConnectionSidecarDbPath('weixin', connectionId);
    if (!batchPath || batchPath === ':memory:') return;
    // Explicit deletion follows transport shutdown. Disable/restart keeps the inbox intact.
    for (const suffix of ['', '-journal', '-wal', '-shm']) {
      try { rmSync(batchPath + suffix, { force: true }); }
      catch { console.warn('[IM] Weixin batch file cleanup failed.'); }
    }
  },
};
