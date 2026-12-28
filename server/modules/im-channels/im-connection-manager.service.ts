/**
 * Thin platform connection manager isolating Vercel Chat SDK (`chat` + `@chat-adapter/slack`)
 * behind a platform-neutral internal transport interface.
 *
 * Guarantees:
 * - Serializes start/stop/reload operations per `connectionId` so old Socket Mode
 *   clients finish `disconnect()`/`shutdown()` before a replacement starts.
 * - Forwards `HTTPS_PROXY`/`HTTP_PROXY` via `HttpsProxyAgent` into `webClientOptions.agent`,
 *   which configures both `@slack/web-api` HTTP calls and `@slack/socket-mode` WebSockets.
 * - Sets `rejectRateLimitedCalls: true` so 429s fail fast with `retryAfterMs` for
 *   the persistent Outbox worker instead of blocking up to 30 minutes.
 * - Enforces `installMode === 'npm'` (or explicit `CLOUDCLI_ENABLE_IM=1`) auto-connect
 *   guard so local `npm run dev` never steals production Slack Socket Mode shards.
 *
 * Consumers: `server/modules/im-channels/` services and tests.
 */

import { Chat } from 'chat';
import { createSlackAdapter } from '@chat-adapter/slack';
import { HttpsProxyAgent } from 'https-proxy-agent';

import { AppError } from '@/shared/utils.js';
import type { ImConnectionRow, ImConnectionTestResult, ImInboundEvent } from '@/shared/types.js';

import type { ImCredentialsService, ResolvedSlackCredentials } from './im-credentials.service.js';
import type { ImDatabaseService } from './im-database.service.js';
import { createWeixinTransport, type loadWeixinPackage } from './im-weixin-transport.service.js';
import { SqliteImStateAdapter } from './im-state-adapter.service.js';

export type ImOutboundSendInput = {
  channelId: string;
  threadTs: string | null;
  markdown: string;
  /** Persistent outbox identity, required for Weixin. */
  sendId?: string;
  attachment?: {kind:'image'|'file'|'voice'|'video'; filename:string; mimeType:string; data:string};
  /** Legacy private snapshot reference issued by the dispatcher for a final Weixin reply. */
  weixinFilesKey?: string;
};

export type ImOutboundEditInput = {
  channelId: string;
  threadTs: string | null;
  messageTs: string;
  markdown: string;
};

export type ImReactionInput = {
  channelId: string;
  threadTs: string | null;
  messageTs: string;
  emoji: string;
};

export type ImOutboundSendResult =
  | { ok: true; messageTs: string }
  | { ok: false; rateLimited: boolean; retryAfterMs?: number; permanent?: boolean; uncertain?: boolean; error: string };

export type ImPlatformTransport = {
  maxFileBytes?: number;
  imageFormats?: readonly string[];
  videoFormats?: readonly string[];
  probeUploadScope?: () => Promise<'granted' | 'missing' | 'unknown'>;
  /** Omitted kinds fall back to a generic upload, then a text notice. */
  media?: Partial<Record<NonNullable<ImOutboundSendInput['attachment']>['kind'],'native'|'file'>>;
  start(): Promise<void>;
  stop(): Promise<void>;
  postMessage(input: ImOutboundSendInput): Promise<ImOutboundSendResult>;
  editMessage(input: ImOutboundEditInput): Promise<ImOutboundSendResult>;
  addReaction?(input: ImReactionInput): Promise<{ ok: boolean; error?: string }>;
  removeReaction?(input: ImReactionInput): Promise<{ ok: boolean; error?: string }>;
  startTyping?(channelId: string): Promise<void>;
  stopTyping?(channelId: string): Promise<void>;
};

export type ImTransportFactory = (input: {
  connection: ImConnectionRow;
  credentials: ResolvedSlackCredentials;
  onInbound: (event: ImInboundEvent) => void | Promise<void>;
}) => ImPlatformTransport;

export type ImAuthTester = (
  credentials: ResolvedSlackCredentials,
) => Promise<ImConnectionTestResult>;

function resolveProxyAgent(): HttpsProxyAgent<string> | undefined {
  const proxyUrl = process.env.HTTPS_PROXY?.trim()
    || process.env.https_proxy?.trim()
    || process.env.HTTP_PROXY?.trim()
    || process.env.http_proxy?.trim();
  if (!proxyUrl) {
    return undefined;
  }
  return new HttpsProxyAgent(proxyUrl);
}

/** Used by the Slack transport when the current IM client asks about uploads. */
export async function probeSlackUploadScope(
  adapter: ReturnType<typeof createSlackAdapter>,
): Promise<'granted' | 'missing' | 'unknown'> {
  try {
    const response = await adapter.webClient.auth.test();
    // acceptedScopes describes auth.test itself, not the installation's grants.
    const scopes = response.response_metadata?.scopes;
    if (!response.ok || !scopes?.some(Boolean)) return 'unknown';
    return scopes.includes('files:write') ? 'granted' : 'missing';
  } catch {
    console.warn('[IM] Slack upload scope could not be determined.');
    return 'unknown';
  }
}

/** Slack transport delivery through the Chat SDK adapter and its configured WebClient. */
export async function postSlackMessage(
  adapter: ReturnType<typeof createSlackAdapter>, input: ImOutboundSendInput,
): Promise<ImOutboundSendResult> {
  try {
    const threadId = adapter.encodeThreadId({
      channel: input.channelId,
      threadTs: input.threadTs ?? '',
    });
    if (input.attachment) {
      const {data,filename,kind,mimeType} = input.attachment;
      const file = Buffer.from(data,'base64');
      try {
        if (kind === 'image' && ['image/png','image/jpeg','image/gif'].includes(mimeType)) {
          // Upload privately first. Sharing in the upload as well would post twice.
          const upload = await adapter.webClient.filesUploadV2({filename,file});
          const id = upload.files[0]?.files?.[0]?.id;
          if (!id) throw new Error('Slack returned no image receipt');
          try {
            const message = await adapter.webClient.chat.postMessage({
              channel:input.channelId, thread_ts:input.threadTs ?? undefined,
              text:input.markdown || filename, mrkdwn:false, unfurl_links:false, unfurl_media:false,
              blocks:[{
                type:'image', slack_file:{id}, alt_text:input.markdown || filename,
                ...(input.markdown ? {title:{type:'plain_text' as const,text:input.markdown}} : {}),
              }],
            });
            if (!message.ts) throw new Error('Slack returned no message receipt');
            return {ok:true,messageTs:message.ts};
          } catch (error) {
            // Only a confirmed block rejection permits a second delivery attempt.
            if (!/invalid_blocks|invalid_slack_file/i.test(classifyPlatformError(error).message)) throw error;
          }
        }
        // Share the caption and file together. A separate chat.postMessage could
        // fail after a successful upload, making a retry duplicate the file.
        const raw = await adapter.webClient.filesUploadV2({
          ...(input.threadTs ? {channel_id:input.channelId,thread_ts:input.threadTs} : {channel_id:input.channelId}),
          initial_comment:input.markdown || undefined,
          filename, file,
        });
        const id = raw.files[0]?.files?.[0]?.id;
        if (!id) throw new Error('Slack returned no file receipt');
        return {ok:true,messageTs:id};
      } catch (error) {
        const classified = classifyPlatformError(error);
        if (/missing_scope|file_uploads_disabled|file_type_not_allowed/i.test(classified.message)) {
          const fallback = await adapter.postMessage(threadId, {
            markdown:[input.markdown,'当前 Slack 无法上传该附件，请检查文件上传权限和类型限制。'].filter(Boolean).join('\n'),
          });
          return {ok:true,messageTs:fallback.id};
        }
        if (classified.rateLimited || classified.permanent) throw error;
        return {ok:false,rateLimited:false,uncertain:true,error:'Slack 附件投递结果未知，请核对。'};
      }
    }
    const raw = await adapter.postMessage(threadId, { markdown: input.markdown });
    return { ok: true, messageTs: raw.id };
  } catch (error) {
    const classified = classifyPlatformError(error);
    return {
      ok: false,
      rateLimited: classified.rateLimited,
      ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
      permanent: classified.permanent,
      error: classified.message,
    };
  }
}

function classifyPlatformError(error: unknown): {
  rateLimited: boolean;
  retryAfterMs?: number;
  permanent: boolean;
  message: string;
} {
  const message = error instanceof Error ? error.message : String(error);
  const record = (error && typeof error === 'object') ? (error as Record<string, unknown>) : null;
  const retryAfterSec = typeof record?.retryAfter === 'number' ? record.retryAfter : undefined;
  const retryAfterMsField = typeof record?.retryAfterMs === 'number' ? record.retryAfterMs : undefined;
  const code = typeof record?.code === 'string' ? record.code : '';

  if (
    retryAfterSec !== undefined
    || retryAfterMsField !== undefined
    || code === 'RATE_LIMITED'
    || /rate.?limit|429/i.test(message)
  ) {
    const retryAfterMs = retryAfterMsField
      ?? (retryAfterSec !== undefined ? Math.max(1000, Math.ceil(retryAfterSec * 1000)) : 5000);
    return { rateLimited: true, retryAfterMs, permanent: false, message };
  }

  const permanent = /invalid_auth|account_inactive|token_revoked|channel_not_found|not_in_channel|missing_scope/i.test(message);
  return { rateLimited: false, permanent, message };
}

/**
 * Determines whether external IM connections may auto-connect on server startup.
 * Local `npm run dev` (`installMode === 'git'`) stays opt-in via `CLOUDCLI_ENABLE_IM=1`
 * so development instances never steal production Slack Socket Mode shards.
 */
export function isImAutoConnectEnabled(installMode: 'git' | 'npm'): boolean {
  if (process.env.CLOUDCLI_DISABLE_IM === '1' || process.env.CLOUDCLI_DISABLE_IM === 'true') {
    return false;
  }
  if (process.env.NODE_ENV === 'test') {
    return false;
  }
  if (process.env.CLOUDCLI_SMOKE_DEV === '1') {
    return false;
  }
  if (process.env.CLOUDCLI_ENABLE_IM === '1' || process.env.CLOUDCLI_ENABLE_IM === 'true') {
    return true;
  }
  return installMode === 'npm';
}

/**
 * Default Slack `auth.test` implementation using `@chat-adapter/slack`.
 * Consumers: `createImConnectionManager`.
 */
export async function defaultTestSlackAuth(
  credentials: ResolvedSlackCredentials,
): Promise<ImConnectionTestResult> {
  try {
    const agent = resolveProxyAgent();
    const adapter = createSlackAdapter({
      mode: 'socket',
      botToken: credentials.botToken,
      appToken: credentials.appToken,
      signingSecret: credentials.signingSecret,
      webClientOptions: {
        timeout: 15_000,
        rejectRateLimitedCalls: true,
        ...(agent ? { agent } : {}),
      },
    });
    const res = await adapter.webClient.auth.test();
    if (!res.ok) {
      return {
        ok: false,
        platform: 'slack',
        error: typeof res.error === 'string' ? res.error : 'Slack auth.test failed',
      };
    }
    return {
      ok: true,
      platform: 'slack',
      workspaceId: typeof res.team_id === 'string' ? res.team_id : undefined,
      teamName: typeof res.team === 'string' ? res.team : undefined,
      botUserId: typeof res.user_id === 'string' ? res.user_id : undefined,
      botId: typeof res.bot_id === 'string' ? res.bot_id : undefined,
    };
  } catch (error) {
    return {
      ok: false,
      platform: 'slack',
      error: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * Normalizes the argument text of Slack's single-entry `/bot <cmd>` Slash Command
 * into our unified command router input (`/`-prefixed command or `/help` when empty).
 * Consumers: `im-connection-manager.service.ts` and unit tests.
 */
export function normalizeSlackBotSlashCommandText(rawText: string): string {
  const trimmed = rawText.replace(/^[\s\u00a0\u3000]+/, '').trim();
  if (!trimmed) {
    return '/help';
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('!')) {
    return trimmed;
  }
  return `/${trimmed}`;
}

/**
 * Wraps `@chat-adapter/slack`'s `routeSocketEvent` so Socket Mode `events_api`
 * and `slash_commands` envelopes are ACKed ONLY AFTER all `waitUntil` tasks
 * (including CloudCLI's durable `im_inbox` SQLite write) succeed.
 *
 * If persistence fails before ACK, clears the SDK's in-flight dedupe markers
 * (`slack:event-delivered:*` and `dedupe:slack:*`) and skips `ack()` so Slack
 * can cleanly redeliver the event.
 *
 * Consumers: `im-connection-manager.service.ts` and reliability tests.
 */
export function installPersistBeforeAckSocketHook(
  adapter: unknown,
  state: { delete(key: string): Promise<void> },
): void {
  const target = adapter as {
    routeSocketEvent?: (
      body: Record<string, unknown>,
      eventType: string,
      ack: (...args: unknown[]) => Promise<void>,
      options?: { waitUntil?: (task: Promise<unknown>) => void; propagateHandlerErrors?: boolean },
      retryNum?: number,
    ) => Promise<void>;
  };
  if (typeof target?.routeSocketEvent !== 'function') {
    return;
  }
  const originalRouteSocketEvent = target.routeSocketEvent.bind(target);
  target.routeSocketEvent = async (body, eventType, ack, options, retryNum) => {
    if (eventType !== 'events_api' && eventType !== 'slash_commands') {
      await originalRouteSocketEvent(body, eventType, ack, options, retryNum);
      return;
    }

    const pendingTasks: Array<Promise<unknown>> = [];
    const deferredAck = async () => undefined;
    const wrappedOptions = {
      ...(options ?? {}),
      propagateHandlerErrors: true,
      waitUntil: (task: Promise<unknown>) => {
        pendingTasks.push(task);
      },
    };

    try {
      await originalRouteSocketEvent(body, eventType, deferredAck, wrappedOptions, retryNum);
      if (pendingTasks.length > 0) {
        await Promise.all(pendingTasks);
      }
      await ack();
    } catch (error) {
      // Clear SDK dedupe markers so Slack redelivery (`retry_num > 0`) is not dropped.
      const eventId = typeof body?.event_id === 'string' ? body.event_id : '';
      const rawEvent = (body?.event && typeof body.event === 'object')
        ? (body.event as Record<string, unknown>)
        : null;
      const msgTs = typeof rawEvent?.ts === 'string' ? rawEvent.ts : '';
      if (eventId) {
        await state.delete(`slack:event-delivered:${eventId}`).catch(() => {
          console.warn('[IM] Failed to clear Slack event deduplication marker.');
        });
      }
      if (msgTs) {
        await state.delete(`dedupe:slack:${msgTs}`).catch(() => {
          console.warn('[IM] Failed to clear Slack message deduplication marker.');
        });
      }
      throw error;
    }
  };
}

/**
 * Creates the per-connection IM lifecycle manager.
 * Consumers: `server/modules/im-channels/index.ts` and module tests.
 */
export function createImConnectionManager(dependencies: {
  db: ImDatabaseService;
  credentials: ImCredentialsService;
  installMode: 'git' | 'npm';
  transportFactory?: ImTransportFactory;
  testAuth?: ImAuthTester;
  loadWeixin?: typeof loadWeixinPackage;
}) {
  let stopping = false;
  const activeTransports = new Map<string, ImPlatformTransport>();
  const lifecycleLocks = new Map<string, Promise<void>>();
  let inboundListener: ((event: ImInboundEvent) => void | Promise<void>) | null = null;

  const createDefaultSlackTransport: ImTransportFactory = ({ connection, credentials, onInbound }) => {
    const agent = resolveProxyAgent();
    const adapter = createSlackAdapter({
      mode: 'socket',
      botToken: credentials.botToken,
      appToken: credentials.appToken,
      signingSecret: credentials.signingSecret,
      webClientOptions: {
        timeout: 15_000,
        rejectRateLimitedCalls: true,
        ...(agent ? { agent } : {}),
      },
    });

    const state = new SqliteImStateAdapter(dependencies.db, connection.connection_id);
    // Use `concurrency: 'concurrent'` so rapid back-to-back DM messages never drop on
    // SDK thread locks; CloudCLI's own `im_inbox` + `botRunRegistry` owns single-flight execution.
    const chat = new Chat({
      userName: connection.display_name || 'cloudcli-bot',
      adapters: { slack: adapter },
      state,
      concurrency: 'concurrent',
    });
    installPersistBeforeAckSocketHook(adapter, state);

    const handleNormalizedMessage = async (
      thread: { id: string; isDM: boolean },
      message: {
        id: string;
        text: string;
        author: { userId: string; isMe: boolean; isBot?: boolean | 'unknown' };
        raw?: unknown;
      },
    ): Promise<void> => {
      const decoded = adapter.decodeThreadId(thread.id);
      const rawObj = (message.raw && typeof message.raw === 'object')
        ? (message.raw as Record<string, unknown>)
        : {};
      const subtype = typeof rawObj.subtype === 'string' ? rawObj.subtype : '';
      const rawTeam = typeof rawObj.team === 'string' && rawObj.team
        ? rawObj.team
        : connection.workspace_id;
      const rawThreadTs = typeof rawObj.thread_ts === 'string' && rawObj.thread_ts
        ? rawObj.thread_ts
        : null;
      const rawTs = typeof rawObj.ts === 'string' && rawObj.ts ? rawObj.ts : message.id;
      const eventId = typeof rawObj.client_msg_id === 'string' && rawObj.client_msg_id
        ? rawObj.client_msg_id
        : null;
      const isThreadReply = Boolean(rawThreadTs && rawThreadTs !== rawTs);

      await onInbound({
        connectionId: connection.connection_id,
        platform: 'slack',
        workspaceId: rawTeam,
        channelId: decoded.channel,
        messageTs: rawTs,
        replyThreadTs: isThreadReply ? rawThreadTs : null,
        eventId,
        externalUserId: message.author.userId,
        text: message.text ?? '',
        isDM: thread.isDM,
        isSelf: message.author.isMe === true || message.author.isBot === true,
        isSystemChange: subtype === 'message_changed' || subtype === 'message_deleted',
      });
    };

    chat.onDirectMessage(async (thread, message) => {
      await handleNormalizedMessage(thread, message);
    });

    chat.onNewMention(async (thread, message) => {
      await handleNormalizedMessage(thread, message);
    });

    chat.onSlashCommand('/bot', async (event) => {
      const rawObj = (event.raw && typeof event.raw === 'object')
        ? (event.raw as Record<string, unknown>)
        : {};
      const rawTeam = typeof rawObj.team_id === 'string' && rawObj.team_id
        ? rawObj.team_id
        : connection.workspace_id;
      const rawChannelId = typeof rawObj.channel_id === 'string' && rawObj.channel_id
        ? rawObj.channel_id
        : adapter.decodeThreadId(event.channel.id).channel;
      const rawChannelName = typeof rawObj.channel_name === 'string' ? rawObj.channel_name : '';
      const isDM = rawChannelName === 'directmessage' || rawChannelId.startsWith('D');
      const triggerId = typeof event.triggerId === 'string' && event.triggerId
        ? event.triggerId
        : (typeof rawObj.trigger_id === 'string' && rawObj.trigger_id ? rawObj.trigger_id : null);
      const normalizedText = normalizeSlackBotSlashCommandText(event.text ?? '');

      await onInbound({
        connectionId: connection.connection_id,
        platform: 'slack',
        workspaceId: rawTeam,
        channelId: rawChannelId,
        messageTs: String(Date.now()),
        replyThreadTs: null,
        eventId: triggerId
          ? `slash:${triggerId}`
          : `slash:${rawChannelId}:${event.user.userId}:${normalizedText}`,
        externalUserId: event.user.userId,
        text: normalizedText,
        isDM,
        isSelf: event.user.isMe === true || event.user.isBot === true,
        isSystemChange: false,
      });
    });

    return {
      media:{image:'native',file:'file'},
      maxFileBytes:20 * 1024 * 1024,
      imageFormats:['png','jpeg','gif'],
      probeUploadScope:() => probeSlackUploadScope(adapter),
      async start(): Promise<void> {
        await chat.initialize();
      },
      async stop(): Promise<void> {
        try {
          await adapter.disconnect();
        } finally {
          await chat.shutdown();
        }
      },
      postMessage: input => postSlackMessage(adapter,input),
      async editMessage(input: ImOutboundEditInput): Promise<ImOutboundSendResult> {
        try {
          const threadId = adapter.encodeThreadId({
            channel: input.channelId,
            threadTs: input.threadTs ?? '',
          });
          const raw = await adapter.editMessage(threadId, input.messageTs, { markdown: input.markdown });
          return { ok: true, messageTs: raw.id };
        } catch (error) {
          const classified = classifyPlatformError(error);
          return {
            ok: false,
            rateLimited: classified.rateLimited,
            ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
            permanent: classified.permanent,
            error: classified.message,
          };
        }
      },
      async addReaction(input: ImReactionInput): Promise<{ ok: boolean; error?: string }> {
        try {
          const threadId = adapter.encodeThreadId({
            channel: input.channelId,
            threadTs: input.threadTs ?? '',
          });
          await adapter.addReaction(threadId, input.messageTs, input.emoji);
          return { ok: true };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/already_reacted/i.test(message)) {
            return { ok: true };
          }
          return { ok: false, error: message };
        }
      },
      async removeReaction(input: ImReactionInput): Promise<{ ok: boolean; error?: string }> {
        try {
          const threadId = adapter.encodeThreadId({
            channel: input.channelId,
            threadTs: input.threadTs ?? '',
          });
          await adapter.removeReaction(threadId, input.messageTs, input.emoji);
          return { ok: true };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          if (/no_reaction/i.test(message)) {
            return { ok: true };
          }
          return { ok: false, error: message };
        }
      },
    };
  };

  const transportFactory = dependencies.transportFactory ?? createDefaultSlackTransport;
  const authTester = dependencies.testAuth ?? defaultTestSlackAuth;

  const runSerialized = async (connectionId: string, task: () => Promise<void>): Promise<void> => {
    const previous = lifecycleLocks.get(connectionId) ?? Promise.resolve();
    const next = previous.catch(() => {
      console.warn('[IM] Previous connection operation failed, continuing queue:', connectionId);
    }).then(task);
    lifecycleLocks.set(connectionId, next);
    try {
      await next;
    } finally {
      if (lifecycleLocks.get(connectionId) === next) {
        lifecycleLocks.delete(connectionId);
      }
    }
  };

  const stopTransportUnlocked = async (connectionId: string): Promise<void> => {
    const existing = activeTransports.get(connectionId);
    if (!existing) {
      return;
    }
    activeTransports.delete(connectionId);
    try {
      await existing.stop();
    } catch (error) {
      console.warn('[ImConnectionManager] Error stopping transport:', {
        connectionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const startConnection = async (connectionId: string): Promise<void> => {
    await runSerialized(connectionId, async () => {
      if (stopping) return;
      await stopTransportUnlocked(connectionId);
      if (stopping) return;
      const row = dependencies.db.getConnectionById(connectionId);
      if (!row || row.enabled !== 1) {
        if (row) {
          dependencies.db.setConnectionStatus(connectionId, 'disabled', null);
        }
        return;
      }

      dependencies.db.setConnectionStatus(connectionId, 'connecting', null);
      try {
        const onInbound = async (event: ImInboundEvent) => {
          if (inboundListener) await inboundListener(event);
          else if (event.platform === 'weixin') throw new Error('IM receiver is not ready.');
        };
        if (row.platform !== 'slack' && row.platform !== 'weixin') throw new Error('Unsupported IM platform.');
        const transport = row.platform === 'weixin'
          ? await createWeixinTransport({
              connection:row, credentials:dependencies.credentials.resolveWeixinCredentials(row.credential_ref),
              db:dependencies.db, onInbound, load:dependencies.loadWeixin,
              onUnexpectedDisconnect: () => {
                // Run full transport shutdown asynchronously under the lifecycle lock so
                // adapter.disconnect() releases activeAccounts and timers without blocking SDK callbacks.
                queueMicrotask(() => {
                  void runSerialized(connectionId, async () => {
                    if (activeTransports.get(connectionId) !== transport) return;
                    await stopTransportUnlocked(connectionId);
                  });
                });
              },
            })
          : transportFactory({connection:row,credentials:dependencies.credentials.resolveSlackCredentials(row.credential_ref),onInbound});
        if (stopping) {
          await transport.stop();
          return;
        }
        await transport.start();
        activeTransports.set(connectionId, transport);
        // Weixin's polling lifecycle reports actual connectivity asynchronously.
        if (row.platform === 'slack') dependencies.db.setConnectionStatus(connectionId, 'connected', null);
      } catch (error) {
        const message = row.platform === 'weixin'
          ? (error instanceof AppError ? error.message : '微信连接启动失败。')
          : error instanceof Error ? error.message : String(error);
        dependencies.db.setConnectionStatus(connectionId, 'error', message);
        console.warn('[ImConnectionManager] Failed to start connection:', {
          connectionId,
          error: message,
          // Weixin keeps the stored status generic, so the original failure is only visible here.
          cause: error instanceof Error ? error.message : String(error),
        });
      }
    });
  };

  const stopConnection = async (connectionId: string, markDisabled = false): Promise<void> => {
    await runSerialized(connectionId, async () => {
      await stopTransportUnlocked(connectionId);
      if (dependencies.db.isHealthy() && dependencies.db.getConnectionById(connectionId)) {
        dependencies.db.setConnectionStatus(
          connectionId,
          markDisabled ? 'disabled' : 'disconnected',
          null,
        );
      }
    });
  };

  return {
    setInboundListener(listener: ((event: ImInboundEvent) => void | Promise<void>) | null): void {
      inboundListener = listener;
    },

    isAutoConnectEnabled(): boolean {
      return isImAutoConnectEnabled(dependencies.installMode);
    },

    startConnection,
    stopConnection,

    async startAllEnabled(): Promise<void> {
      if (!this.isAutoConnectEnabled()) {
        console.info(
          `[ImConnectionManager] Skipping auto-connect (installMode=${dependencies.installMode}, NODE_ENV=${process.env.NODE_ENV ?? ''}); set CLOUDCLI_ENABLE_IM=1 to opt in during local dev.`,
        );
        return;
      }
      const connections = dependencies.db.listAllConnections();
      for (const conn of connections) {
        if (stopping) break;
        // HTTP may have already started or reconfigured this connection.
        if (activeTransports.has(conn.connection_id) || lifecycleLocks.has(conn.connection_id)) continue;
        if (conn.enabled === 1) {
          const started = performance.now();
          await startConnection(conn.connection_id);
          console.info(`[Startup] IM ${conn.platform} connection attempt ${Math.round(performance.now() - started)}ms`);
        }
      }
    },

    async stopAll(): Promise<void> {
      stopping = true;
      // Queue stops behind in-flight starts before shutdown closes im.db.
      const ids = [...new Set([...activeTransports.keys(), ...lifecycleLocks.keys()])];
      await Promise.all(ids.map((id) => stopConnection(id, false)));
    },

    getActiveTransport(connectionId: string): ImPlatformTransport | null {
      return activeTransports.get(connectionId) ?? null;
    },

    async postMessage(connectionId: string, input: ImOutboundSendInput): Promise<ImOutboundSendResult> {
      const transport = activeTransports.get(connectionId);
      if (!transport) {
        return {
          ok: false,
          rateLimited: false,
          permanent: false,
          error: `IM connection "${connectionId}" is not currently connected.`,
        };
      }
      if (input.attachment && !transport.media?.[input.attachment.kind] && !transport.media?.file) {
        return transport.postMessage({
          channelId:input.channelId,threadTs:input.threadTs,sendId:input.sendId,
          markdown:[input.markdown,'当前渠道无法发送该附件，请在 CloudCLI 中查看。'].filter(Boolean).join('\n'),
        });
      }
      return transport.postMessage(input);
    },

    async editMessage(connectionId: string, input: ImOutboundEditInput): Promise<ImOutboundSendResult> {
      const transport = activeTransports.get(connectionId);
      if (!transport) {
        return {
          ok: false,
          rateLimited: false,
          permanent: false,
          error: `IM connection "${connectionId}" is not currently connected.`,
        };
      }
      return transport.editMessage(input);
    },

    async addReaction(connectionId: string, input: ImReactionInput): Promise<{ ok: boolean; error?: string }> {
      const transport = activeTransports.get(connectionId);
      if (!transport || !transport.addReaction) {
        return {
          ok: false,
          error: `IM connection "${connectionId}" does not support reactions.`,
        };
      }
      return transport.addReaction(input);
    },

    async removeReaction(connectionId: string, input: ImReactionInput): Promise<{ ok: boolean; error?: string }> {
      const transport = activeTransports.get(connectionId);
      if (!transport || !transport.removeReaction) {
        return {
          ok: false,
          error: `IM connection "${connectionId}" does not support reaction removal.`,
        };
      }
      return transport.removeReaction(input);
    },

    async startTyping(connectionId: string, channelId: string): Promise<void> {
      const transport = activeTransports.get(connectionId);
      if (!transport?.startTyping) return;
      await transport.startTyping(channelId);
    },

    async stopTyping(connectionId: string, channelId: string): Promise<void> {
      const transport = activeTransports.get(connectionId);
      if (!transport?.stopTyping) return;
      await transport.stopTyping(channelId);
    },

    async testCredentials(credentials: ResolvedSlackCredentials): Promise<ImConnectionTestResult> {
      return authTester(credentials);
    },
  };
}

export type ImConnectionManager = ReturnType<typeof createImConnectionManager>;
