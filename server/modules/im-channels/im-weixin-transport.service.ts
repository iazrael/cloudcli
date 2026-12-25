/** Thin host boundary for the optional standalone Chat SDK Weixin package. No iLink protocol lives here. */
import { Chat, type Adapter, type Message } from 'chat';

import type { ImConnectionRow, ImConnectionStatus, ImInboundEvent } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';
import type { ImPlatformTransport } from './im-connection-manager.service.js';
import type { WeixinCredentials } from './im-credentials.service.js';
import type { ImDatabaseService } from './im-database.service.js';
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
  postText(threadId: string, text: string, options: {sendId: string}): Promise<{id: string}>;
  disconnect(): Promise<void>;
};
type Inbound = {accountId: string; eventId: string; threadId: string; message: Message};
type WxModule = {
  ILINK_PROTOCOL_VERSION: string;
  startWeixinLogin(options: LoginOptions): Promise<{accountId: string; token: string; baseUrl: string; userId?: string}>;
  createWeixinAdapter(options: {
    accountId: string; ownerId: string; token: string; baseUrl: string; mediaEnabled: false;
    durableInbound(event: Inbound): Promise<void>;
    onConnectionState(state: {status: string}): void;
  }): WxAdapter;
  decodeThreadId(threadId: string): Peer;
  markdownToPlainText(text: string): string;
};

/** Fixed-name ESM load at first use only; also used by the QR login service. Never install or fetch packages at runtime. */
export async function loadWeixinPackage(): Promise<WxModule> {
  const packageName: string = '@iazrael/chat-adapter-weixin';
  let pkg: Partial<WxModule>;
  try { pkg = await import(packageName); } catch {
    throw new AppError('微信适配器未安装或加载失败。', {code: 'IM_WEIXIN_PACKAGE_UNAVAILABLE', statusCode: 503});
  }
  if (pkg.ILINK_PROTOCOL_VERSION !== '3.0.0-beta-1' || typeof pkg.createWeixinAdapter !== 'function'
    || typeof pkg.startWeixinLogin !== 'function' || typeof pkg.decodeThreadId !== 'function'
    || typeof pkg.markdownToPlainText !== 'function') {
    throw new AppError('微信适配器版本不兼容。', {code: 'IM_WEIXIN_PACKAGE_INCOMPATIBLE', statusCode: 503});
  }
  return pkg as WxModule;
}

/** Creates one self-only DM transport for the connection manager. The host owns inbox and outbox durability. */
export async function createWeixinTransport(input: {
  connection: ImConnectionRow; credentials: WeixinCredentials; db: ImDatabaseService;
  onInbound(event: ImInboundEvent): Promise<void>;
  load?: typeof loadWeixinPackage;
}): Promise<ImPlatformTransport> {
  const { connection, credentials, db } = input;
  if (!credentials.ownerId || credentials.accountId !== connection.workspace_id
    || credentials.accountId !== connection.external_installation_id) {
    throw new AppError('微信连接与已验证身份不一致。', {code:'IM_WEIXIN_ACCOUNT_MISMATCH',statusCode:409});
  }
  const pkg = await (input.load ?? loadWeixinPackage)();
  db.protectWeixinStateFiles();
  let stopped = false;
  const isCurrent = () => {
    const current = db.getConnectionById(connection.connection_id);
    return !stopped && current?.enabled === 1 && current.credential_ref === connection.credential_ref;
  };
  const adapter = pkg.createWeixinAdapter({
    ...credentials, mediaEnabled: false,
    async durableInbound({accountId,eventId,threadId,message}) {
      if (!isCurrent()) throw new Error('Weixin connection stopped.');
      const peer = pkg.decodeThreadId(threadId);
      if (accountId !== credentials.accountId || peer.accountId !== accountId || peer.userId !== credentials.ownerId
        || message.author.userId !== peer.userId || message.author.isMe || message.author.isBot === true) return;
      if (!eventId || !message.text.trim()) return;
      await input.onInbound({connectionId:connection.connection_id,platform:'weixin',workspaceId:accountId,
        externalUserId:peer.userId,channelId:threadId,eventId,messageTs:message.id,replyThreadTs:null,
        isDM:true,isSelf:false,isSystemChange:false,text:message.text});
    },
    onConnectionState({status}) {
      if (!db.isHealthy() || !isCurrent()) return;
      const mapped: ImConnectionStatus = status === 'connected' ? 'connected'
        : status === 'connecting' || status === 'retrying' ? 'connecting'
        : status === 'reauthorization-required' ? 'error' : 'disconnected';
      db.setConnectionStatus(connection.connection_id,mapped,status === 'reauthorization-required' ? '请重新授权微信。' : null);
    },
  });
  const chat = new Chat({userName:'cloudcli',adapters:{weixin:adapter},state:new SqliteImStateAdapter(db,connection.connection_id)});
  return {
    async start() { try { await chat.initialize(); } catch (e) { stopped = true; await adapter.disconnect(); throw e; } },
    async stop() { stopped = true; try {await adapter.disconnect();} finally {await chat.shutdown();} },
    async editMessage() {return {ok:false,rateLimited:false,permanent:true,error:'微信不支持编辑消息。'};},
    async postMessage({channelId,threadTs,markdown,sendId}) {
      if (!sendId || threadTs || !isCurrent()) return {ok:false,rateLimited:false,permanent:true,error:'无效的微信出件。'};
      let plain: string;
      try {
        const peer = pkg.decodeThreadId(channelId);
        if (peer.accountId !== credentials.accountId || peer.userId !== credentials.ownerId) throw new Error();
        plain = pkg.markdownToPlainText(markdown);
      } catch {return {ok:false,rateLimited:false,permanent:true,error:'微信收件人或内容无效。'};}
      try {
        const result = await adapter.postText(channelId,plain,{sendId});
        return {ok:true,messageTs:result.id};
      } catch (e) {
        // Unknown exceptions after entering the adapter cannot prove that no segment was accepted.
        const error = e as {outcome?:string;acceptedSegments?:number} | null;
        const rejected = error?.outcome === 'rejected' && error.acceptedSegments === 0;
        return {ok:false,rateLimited:false,permanent:rejected,uncertain:!rejected,
          error:rejected?'微信拒绝了此次发送。':'微信投递结果未知，需核对，不自动重发。'};
      }
    },
  };
}
