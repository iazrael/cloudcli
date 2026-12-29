/**
 * Slack Socket Mode transport and platform driver built on Vercel Chat SDK
 * (`chat` + `@chat-adapter/slack`).
 *
 * Isolates all Slack-specific WebClient/Socket Mode options, proxy forwarding,
 * persist-before-ACK wrapping, file/image uploads, and capability metadata.
 *
 * Consumers: `im-platform-registry.service.ts`, `im-connection-manager.service.ts`,
 * and module unit/reliability tests.
 */

import { Chat } from 'chat';
import { createSlackAdapter } from '@chat-adapter/slack';
import { HttpsProxyAgent } from 'https-proxy-agent';

import type { ImConnectionRow, ImConnectionTestResult, ImInboundEvent } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import type { ResolvedSlackCredentials } from './im-credentials.service.js';
import type {
  ImOutboundEditInput,
  ImOutboundSendInput,
  ImOutboundSendResult,
  ImPlatformCapabilities,
  ImPlatformDriver,
  ImPlatformTransport,
  ImReactionInput,
} from './im-platform-registry.service.js';
import { SqliteImStateAdapter } from './im-state-adapter.service.js';

export type ImSlackTransportFactory = (input: {
  connection: ImConnectionRow;
  credentials: ResolvedSlackCredentials;
  onInbound: (event: ImInboundEvent) => void | Promise<void>;
}) => ImPlatformTransport;

export type ImSlackAuthTester = (
  credentials: ResolvedSlackCredentials,
) => Promise<ImConnectionTestResult>;

export type SlackDriverOverrides = {
  transportFactory?: ImSlackTransportFactory;
  testAuth?: ImSlackAuthTester;
};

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

function classifySlackError(error: unknown): {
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
 * Probes whether the Slack installation has been granted `files:write`.
 * Consumers: `im-slack-transport.service.ts` and `im-slack-delivery.test.ts`.
 */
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

/**
 * Delivers a text or attachment message through the Slack Chat SDK adapter.
 * Consumers: `im-slack-transport.service.ts` and `im-slack-delivery.test.ts`.
 */
export async function postSlackMessage(
  adapter: ReturnType<typeof createSlackAdapter>,
  input: ImOutboundSendInput,
): Promise<ImOutboundSendResult> {
  try {
    const threadId = adapter.encodeThreadId({
      channel: input.channelId,
      threadTs: input.threadTs ?? '',
    });
    if (input.attachment) {
      const { data, filename, kind, mimeType } = input.attachment;
      const file = Buffer.from(data, 'base64');
      try {
        if (kind === 'image' && ['image/png', 'image/jpeg', 'image/gif'].includes(mimeType)) {
          // Upload privately first. Sharing in the upload as well would post twice.
          const upload = await adapter.webClient.filesUploadV2({ filename, file });
          const id = upload.files[0]?.files?.[0]?.id;
          if (!id) throw new Error('Slack returned no image receipt');
          try {
            const message = await adapter.webClient.chat.postMessage({
              channel: input.channelId,
              thread_ts: input.threadTs ?? undefined,
              text: input.markdown || filename,
              mrkdwn: false,
              unfurl_links: false,
              unfurl_media: false,
              blocks: [{
                type: 'image',
                slack_file: { id },
                alt_text: input.markdown || filename,
                ...(input.markdown ? { title: { type: 'plain_text' as const, text: input.markdown } } : {}),
              }],
            });
            if (!message.ts) throw new Error('Slack returned no message receipt');
            return { ok: true, messageTs: message.ts };
          } catch (error) {
            // Only a confirmed block rejection permits a second delivery attempt.
            if (!/invalid_blocks|invalid_slack_file/i.test(classifySlackError(error).message)) throw error;
          }
        }
        // Share the caption and file together. A separate chat.postMessage could
        // fail after a successful upload, making a retry duplicate the file.
        const raw = await adapter.webClient.filesUploadV2({
          ...(input.threadTs
            ? { channel_id: input.channelId, thread_ts: input.threadTs }
            : { channel_id: input.channelId }),
          initial_comment: input.markdown || undefined,
          filename,
          file,
        });
        const id = raw.files[0]?.files?.[0]?.id;
        if (!id) throw new Error('Slack returned no file receipt');
        return { ok: true, messageTs: id };
      } catch (error) {
        const classified = classifySlackError(error);
        if (/missing_scope|file_uploads_disabled|file_type_not_allowed/i.test(classified.message)) {
          const fallback = await adapter.postMessage(threadId, {
            markdown: [input.markdown, '当前 Slack 无法上传该附件，请检查文件上传权限和类型限制。'].filter(Boolean).join('\n'),
          });
          return { ok: true, messageTs: fallback.id };
        }
        if (classified.rateLimited || classified.permanent) throw error;
        return { ok: false, rateLimited: false, uncertain: true, error: 'Slack 附件投递结果未知，请核对。' };
      }
    }
    const raw = await adapter.postMessage(threadId, { markdown: input.markdown });
    return { ok: true, messageTs: raw.id };
  } catch (error) {
    const classified = classifySlackError(error);
    return {
      ok: false,
      rateLimited: classified.rateLimited,
      ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
      permanent: classified.permanent,
      error: classified.message,
    };
  }
}

/**
 * Default Slack `auth.test` implementation using `@chat-adapter/slack`.
 * Consumers: `im-slack-transport.service.ts` and `im-connection-manager.service.ts`.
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
 * Consumers: `im-slack-transport.service.ts` and unit tests.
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
 * Consumers: `im-slack-transport.service.ts` and reliability tests.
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

const SLACK_CAPABILITIES: ImPlatformCapabilities = {
  reactions: true,
  streamingPreview: true,
  progressOnBarrier: false,
  typingIndicator: false,
  finalReplyChunking: 'dispatcher',
  ingressDebounce: 'inbox',
  inboundBackpressure: 'notify_queue_full',
  uncertainOnMidSendCrash: false,
  releaseSdkLockOnStartup: false,
  reportsConnectedAsync: false,
  accessPolicy: 'installation_owner_only',
  identityManagement: 'manual',
  uploadScopeName: 'files:write',
};

function createDefaultSlackTransport(
  input: Parameters<ImSlackTransportFactory>[0] & { state: SqliteImStateAdapter },
): ImPlatformTransport {
  const { connection, credentials, onInbound, state } = input;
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
    media: { image: 'native', file: 'file' },
    maxFileBytes: 20 * 1024 * 1024,
    imageFormats: ['png', 'jpeg', 'gif'],
    probeUploadScope: () => probeSlackUploadScope(adapter),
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
    postMessage: (msg) => postSlackMessage(adapter, msg),
    async editMessage(msg: ImOutboundEditInput): Promise<ImOutboundSendResult> {
      try {
        const threadId = adapter.encodeThreadId({
          channel: msg.channelId,
          threadTs: msg.threadTs ?? '',
        });
        const raw = await adapter.editMessage(threadId, msg.messageTs, { markdown: msg.markdown });
        return { ok: true, messageTs: raw.id };
      } catch (error) {
        const classified = classifySlackError(error);
        return {
          ok: false,
          rateLimited: classified.rateLimited,
          ...(classified.retryAfterMs !== undefined ? { retryAfterMs: classified.retryAfterMs } : {}),
          permanent: classified.permanent,
          error: classified.message,
        };
      }
    },
    async addReaction(reaction: ImReactionInput): Promise<{ ok: boolean; error?: string }> {
      try {
        const threadId = adapter.encodeThreadId({
          channel: reaction.channelId,
          threadTs: reaction.threadTs ?? '',
        });
        await adapter.addReaction(threadId, reaction.messageTs, reaction.emoji);
        return { ok: true };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/already_reacted/i.test(message)) {
          return { ok: true };
        }
        return { ok: false, error: message };
      }
    },
    async removeReaction(reaction: ImReactionInput): Promise<{ ok: boolean; error?: string }> {
      try {
        const threadId = adapter.encodeThreadId({
          channel: reaction.channelId,
          threadTs: reaction.threadTs ?? '',
        });
        await adapter.removeReaction(threadId, reaction.messageTs, reaction.emoji);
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
}

/**
 * Slack platform driver registered in `im-platform-registry.service.ts`.
 * Consumers: `im-platform-registry.service.ts`.
 */
export const slackPlatformDriver: ImPlatformDriver = {
  platform: 'slack',
  displayName: 'Slack',
  capabilities: SLACK_CAPABILITIES,
  createTransport({ connection, credentials, db, onInbound, overrides }) {
    const resolved = credentials.resolveSlackCredentials(connection.credential_ref);
    const slackOverrides = overrides as SlackDriverOverrides | undefined;
    if (slackOverrides?.transportFactory) {
      return slackOverrides.transportFactory({ connection, credentials: resolved, onInbound });
    }
    return createDefaultSlackTransport({
      connection,
      credentials: resolved,
      onInbound,
      state: new SqliteImStateAdapter(db, connection.connection_id),
    });
  },
  formatStartError(error) {
    return error instanceof Error ? error.message : String(error);
  },
  testConnection(connection, { credentials, overrides }) {
    const creds = credentials.resolveSlackCredentials(connection.credential_ref);
    const tester = (overrides as SlackDriverOverrides | undefined)?.testAuth ?? defaultTestSlackAuth;
    return tester(creds);
  },
  testDraftCredentials(draft, { credentials, overrides }) {
    const creds = credentials.resolveDraftSlackCredentials({
      botToken: draft.botToken ?? '',
      appToken: draft.appToken ?? '',
      signingSecret: draft.signingSecret,
    });
    const tester = (overrides as SlackDriverOverrides | undefined)?.testAuth ?? defaultTestSlackAuth;
    return tester(creds);
  },
  async prepareManualConnectionCreate({ botName, payload }, { credentials, overrides }) {
    const botToken = payload.credentials.botToken ?? '';
    const appToken = payload.credentials.appToken ?? '';
    const signingSecret = payload.credentials.signingSecret;
    let resolvedWorkspaceId = payload.workspaceId?.trim() || '';
    let resolvedDisplayName = payload.displayName?.trim() || '';
    const tester = (overrides as SlackDriverOverrides | undefined)?.testAuth ?? defaultTestSlackAuth;

    if (!resolvedWorkspaceId) {
      const draftCreds = credentials.resolveDraftSlackCredentials({
        botToken,
        appToken,
        signingSecret,
      });
      const probe = await tester(draftCreds);
      if (!probe.ok || !probe.workspaceId) {
        throw new AppError(
          probe.error
            ? `Failed to detect Slack Workspace ID: ${probe.error}`
            : 'Failed to detect Slack Workspace ID from Slack auth.test. Please verify your Bot Token and App Token, or enter Workspace ID manually.',
          {
            code: 'IM_WORKSPACE_DETECTION_FAILED',
            statusCode: 400,
          },
        );
      }
      resolvedWorkspaceId = probe.workspaceId;
      if (!resolvedDisplayName) {
        const teamName = probe.teamName?.trim();
        const fallbackName = teamName
          ? `${teamName} Slack`
          : (botName.trim() ? `${botName.trim()} Slack` : 'Slack');
        resolvedDisplayName = fallbackName.slice(0, 80);
      }
    } else if (!resolvedDisplayName) {
      const fallbackName = botName.trim() ? `${botName.trim()} Slack` : 'Slack';
      resolvedDisplayName = fallbackName.slice(0, 80);
    }

    const savedCreds = credentials.saveSlackCredentials({
      botToken,
      appToken,
      signingSecret,
    });
    const externalInstallationId = payload.externalInstallationId
      ?? `${resolvedWorkspaceId}:${savedCreds.credentialRef}`;

    return {
      displayName: resolvedDisplayName,
      workspaceId: resolvedWorkspaceId,
      externalInstallationId,
      credentialRef: savedCreds.credentialRef,
      credentialMask: savedCreds.credentialMask,
    };
  },
  prepareManualConnectionUpdate({ existing, credentials: draft }, { credentials }) {
    if (!draft.botToken && !draft.appToken) {
      return {
        credentialRef: existing.credential_ref,
        credentialMask: existing.credential_mask,
        credentialsUpdated: false,
      };
    }
    if (!draft.botToken || !draft.appToken) {
      throw new AppError('Updating Slack credentials requires both botToken and appToken.', {
        code: 'IM_CREDENTIALS_INCOMPLETE',
        statusCode: 400,
      });
    }
    const saved = credentials.saveSlackCredentials(
      {
        botToken: draft.botToken,
        appToken: draft.appToken,
        signingSecret: draft.signingSecret,
      },
      existing.credential_ref,
    );
    return {
      credentialRef: saved.credentialRef,
      credentialMask: saved.credentialMask,
      credentialsUpdated: true,
    };
  },
  loadInboundAttachments(db, connectionId, sourceKeys, maxAttachments) {
    return db.loadInboundAttachments(connectionId, sourceKeys, maxAttachments);
  },
};
