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

import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import path from 'node:path';

import { Chat } from 'chat';
import { createSlackAdapter, type AttachmentTransport } from '@chat-adapter/slack';
import { HttpsProxyAgent } from 'https-proxy-agent';

import { getGlobalImageAssetsDir, type ChatAttachmentDescriptor } from '@/shared/index.js';
import type { ImConnectionRow, ImConnectionTestResult, ImInboundEvent } from '@/shared/types.js';
import { AppError, sanitizeStorageFileName } from '@/shared/utils.js';

import type { ResolvedSlackCredentials } from './im-credentials.service.js';
import type { ImDatabaseService } from './im-database.service.js';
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

const SLACK_MAX_FILE_BYTES = 20 * 1024 * 1024;
const SLACK_MAX_BATCH_BYTES = 32 * 1024 * 1024;
const SLACK_MAX_INBOUND_ATTACHMENTS = 20;

export type SlackInboundAttachment = {
  type?: string;
  url?: string;
  name?: string;
  mimeType?: string;
  size?: number;
  fetchData?: () => Promise<Buffer | ArrayBuffer>;
};

export type ImSlackTransportFactory = (input: {
  connection: ImConnectionRow;
  credentials: ResolvedSlackCredentials;
  onInbound: (event: ImInboundEvent) => ({ accepted: boolean; reason?: string } | void) | Promise<{ accepted: boolean; reason?: string } | void>;
}) => ImPlatformTransport;

export type ImSlackAuthTester = (
  credentials: ResolvedSlackCredentials,
) => Promise<ImConnectionTestResult>;

export type SlackDriverOverrides = {
  transportFactory?: ImSlackTransportFactory;
  testAuth?: ImSlackAuthTester;
  createAdapter?: typeof createSlackAdapter;
  fileTransport?: AttachmentTransport;
};

function isBlockedIpv4(ipv4: string): boolean {
  const parts = ipv4.split('.').map((p) => Number.parseInt(p, 10));
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return true;
  }
  const [a = 0, b = 0] = parts;
  return a === 0
    || a === 10
    || a === 127
    || (a === 100 && b >= 64 && b <= 127)
    || (a === 169 && b === 254)
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || a >= 224;
}

function extractIpv4FromMappedIpv6(cleanIpv6: string): string | null {
  // Dotted form: `::ffff:127.0.0.1` or `0:0:0:0:0:ffff:127.0.0.1`
  const dottedMatch = /^(?:::|(?:0+:){5})ffff:(\d{1,3}(?:\.\d{1,3}){3})$/.exec(cleanIpv6);
  if (dottedMatch?.[1]) {
    return dottedMatch[1];
  }
  // WHATWG URL normalized hex form: `::ffff:7f00:1` or `0:0:0:0:0:ffff:7f00:1`
  const hexMatch = /^(?:::|(?:0+:){5})ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(cleanIpv6);
  if (hexMatch?.[1] && hexMatch?.[2]) {
    const hi = Number.parseInt(hexMatch[1], 16);
    const lo = Number.parseInt(hexMatch[2], 16);
    return `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
  }
  return null;
}

function isBlockedDownloadHostname(hostname: string): boolean {
  const clean = hostname.replace(/^\[|\]$/g, '').trim().toLowerCase();
  if (
    !clean
    || clean === 'localhost'
    || clean.endsWith('.localhost')
    || clean.endsWith('.local')
    || clean.endsWith('.internal')
  ) {
    return true;
  }
  const ipVersion = isIP(clean);
  if (ipVersion === 4) {
    return isBlockedIpv4(clean);
  }
  if (ipVersion === 6) {
    const mappedIpv4 = extractIpv4FromMappedIpv6(clean);
    if (mappedIpv4) {
      return isBlockedIpv4(mappedIpv4);
    }
    return clean === '::'
      || clean === '::1'
      || /^fe[89ab][0-9a-f]:/.test(clean)
      || /^f[cd][0-9a-f]{2}:/.test(clean)
      || /^ff[0-9a-f]{2}:/.test(clean);
  }
  return false;
}

async function removeStagedAttachmentFiles(
  attachments: ReadonlyArray<{ path: string }>,
  reason: string,
): Promise<void> {
  await Promise.all(
    attachments.map((att) =>
      rm(att.path, { force: true }).catch((err) => {
        console.warn(`[IM] Could not remove staged Slack attachment (${reason}):`, {
          path: att.path,
          error: err instanceof Error ? err.message : String(err),
        });
      }),
    ),
  );
}

function createProxySlackFileTransport(agent: HttpsProxyAgent<string>): AttachmentTransport {
  return (url, signal, headers) => new Promise((resolve, reject) => {
    if (url.protocol !== 'https:' || isBlockedDownloadHostname(url.hostname)) {
      reject(new Error(`Refused untrusted Slack attachment download URL: ${url.protocol}//${url.hostname}`));
      return;
    }
    if (signal.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Slack attachment download aborted'));
      return;
    }
    const onAbort = () => {
      req.destroy(signal.reason instanceof Error ? signal.reason : new Error('Slack attachment download aborted'));
    };
    const req = https.request(
      url,
      {
        method: 'GET',
        headers,
        agent,
      },
      (res) => {
        signal.removeEventListener('abort', onAbort);
        resolve(res);
      },
    );
    signal.addEventListener('abort', onAbort, { once: true });
    req.on('error', (err) => {
      signal.removeEventListener('abort', onAbort);
      reject(err);
    });
    req.end();
  });
}

function classifySlackAttachmentDownloadError(error: unknown): {
  permanent: boolean;
  notice: string;
} {
  const message = error instanceof Error ? error.message : String(error);
  if (/files:read|HTML login page/i.test(message)) {
    return {
      permanent: true,
      notice: '[Slack 附件无法读取：请确认 Slack App 已授予 files:read 权限]',
    };
  }
  if (/exceeds the download limit|exceeds its declared length/i.test(message)) {
    return {
      permanent: true,
      notice: '[Slack 附件超过 20 MiB 大小限制]',
    };
  }
  if (/Refused untrusted| HTTPS |401|403|404/i.test(message)) {
    return {
      permanent: true,
      notice: '[部分 Slack 附件无法读取]',
    };
  }
  return {
    permanent: false,
    notice: '[部分 Slack 附件下载失败]',
  };
}

/**
 * Downloads, validates, and persists inbound Slack attachments into CloudCLI's
 * global chat assets directory, returning ordered placeholder lines (`[图片 N]` / `[文件 N]`)
 * and runtime attachment descriptors.
 *
 * Transient download errors clean up any partial files from this message and
 * rethrow so `installPersistBeforeAckSocketHook` skips Socket Mode `ack()` for retry.
 *
 * Consumers: `im-slack-transport.service.ts` and `im-slack-delivery.test.ts`.
 */
export async function readSlackInboundAttachments(
  rawText: string,
  items: ReadonlyArray<SlackInboundAttachment>,
): Promise<{
  text: string;
  attachments: ChatAttachmentDescriptor[];
  hasFileAttachment: boolean;
  permanentFailureNotice: string | null;
}> {
  const trimmedText = rawText.trim();
  const attachments: ChatAttachmentDescriptor[] = [];
  const placeholderLines: string[] = [];
  const issueLines: string[] = [];
  let hasFileAttachment = false;
  let totalBytes = 0;

  try {
    const cappedItems = items.slice(0, SLACK_MAX_INBOUND_ATTACHMENTS);
    if (items.length > SLACK_MAX_INBOUND_ATTACHMENTS) {
      issueLines.push(`[Slack 单条消息最多处理 ${SLACK_MAX_INBOUND_ATTACHMENTS} 个附件，多余附件已忽略]`);
    }

    for (const item of cappedItems) {
      const displayName = item.name?.trim() || (item.type === 'image' ? 'image.bin' : 'attachment.bin');
      if (typeof item.size === 'number' && item.size > SLACK_MAX_FILE_BYTES) {
        issueLines.push('[Slack 附件超过 20 MiB 大小限制]');
        continue;
      }
      if (!item.fetchData) {
        issueLines.push('[部分 Slack 附件无法读取]');
        continue;
      }

      let bytes: Buffer;
      try {
        const rawBytes = await item.fetchData();
        bytes = Buffer.isBuffer(rawBytes) ? rawBytes : Buffer.from(rawBytes);
      } catch (error) {
        const classified = classifySlackAttachmentDownloadError(error);
        if (!classified.permanent) {
          throw error;
        }
        console.warn('[ImSlackTransport] Permanent Slack attachment download failure:', {
          error: error instanceof Error ? error.message : String(error),
        });
        issueLines.push(classified.notice);
        continue;
      }

      if (bytes.length > SLACK_MAX_FILE_BYTES) {
        issueLines.push('[Slack 附件超过 20 MiB 大小限制]');
        continue;
      }
      if (totalBytes + bytes.length > SLACK_MAX_BATCH_BYTES) {
        issueLines.push('[Slack 单批附件总大小超过 32 MiB 限制，后续附件已忽略]');
        break;
      }

      let safeName = sanitizeStorageFileName(displayName).slice(-120) || 'attachment.bin';
      let mimeType = item.mimeType?.trim() || 'application/octet-stream';
      const looksLikeImage = item.type === 'image'
        || mimeType.toLowerCase().startsWith('image/')
        || /\.(?:png|jpe?g|gif|webp)$/i.test(safeName);
      let isVerifiedImage = false;

      if (looksLikeImage) {
        const { default: sharp } = await import('sharp');
        try {
          const { format } = await sharp(bytes).metadata();
          if (!format || !['jpeg', 'png', 'webp', 'gif'].includes(format)) {
            throw new Error('Unsupported image format');
          }
          mimeType = `image/${format}`;
          safeName = `image.${format}`;
          isVerifiedImage = true;
        } catch {
          console.warn('[IM] Slack image could not be identified.');
          issueLines.push('[Slack 图片无法识别]');
          continue;
        }
      }

      const directory = getGlobalImageAssetsDir();
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const filePath = path.join(directory, `${randomUUID()}-${safeName}`);
      await writeFile(filePath, bytes, { flag: 'wx', mode: 0o600 });
      totalBytes += bytes.length;
      attachments.push({
        path: filePath,
        name: displayName,
        mimeType,
        size: bytes.length,
      });
      if (!isVerifiedImage) {
        hasFileAttachment = true;
      }
      placeholderLines.push(`[${isVerifiedImage ? '图片' : '文件'} ${attachments.length}]`);
    }
  } catch (error) {
    await removeStagedAttachmentFiles(attachments, 'download_failed');
    throw error;
  }

  const lines = [
    ...(trimmedText ? [trimmedText] : []),
    ...placeholderLines,
    ...((trimmedText || attachments.length > 0) ? issueLines : []),
  ];
  return {
    text: lines.join('\n').trim(),
    attachments,
    hasFileAttachment,
    permanentFailureNotice: !trimmedText && attachments.length === 0 && issueLines.length > 0
      ? issueLines.join('\n')
      : null,
  };
}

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
  input: Parameters<ImSlackTransportFactory>[0] & {
    db: ImDatabaseService;
    state: SqliteImStateAdapter;
    createAdapter?: typeof createSlackAdapter;
    fileTransport?: AttachmentTransport;
  },
): ImPlatformTransport {
  const { connection, credentials, db, onInbound, state } = input;
  const agent = resolveProxyAgent();
  const effectiveFileTransport = input.fileTransport
    ?? (agent ? createProxySlackFileTransport(agent) : undefined);
  const adapterFactory = input.createAdapter ?? createSlackAdapter;
  const adapter = adapterFactory({
    mode: 'socket',
    botToken: credentials.botToken,
    appToken: credentials.appToken,
    signingSecret: credentials.signingSecret,
    ...(effectiveFileTransport ? { fileTransport: effectiveFileTransport } : {}),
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

  type SlackInboundOwnership = {
    bindingId: string;
    configVersion: number;
    conversationId: string | null;
    sessionId: string | null;
    resetEpoch: string;
  };
  type CachedSlackInboundPayload = {
    text: string;
    attachments: ChatAttachmentDescriptor[];
    hasFileAttachment: boolean;
    owner?: SlackInboundOwnership;
  };

  const readOwnership = (
    workspaceId: string,
    channelId: string,
    externalUserId: string,
    isDM: boolean,
  ): SlackInboundOwnership | null => {
    if (!db.isHealthy()) return null;
    const currentConn = db.getConnectionById(connection.connection_id);
    if (!currentConn || currentConn.enabled !== 1) return null;
    if (currentConn.workspace_id && workspaceId !== currentConn.workspace_id) return null;
    if (!isDM && currentConn.group_mode === 'disabled') return null;
    const activeBinding = db.findActiveBinding(connection.connection_id, workspaceId, externalUserId);
    if (!activeBinding) return null;
    const canonicalThreadKey = `dm:${workspaceId}:${channelId}:${externalUserId}`;
    const existingConv = db.getConversationByKey(connection.connection_id, canonicalThreadKey);
    const activeConv = existingConv?.status === 'active' ? existingConv : null;
    return {
      bindingId: activeBinding.binding_id,
      configVersion: currentConn.config_version,
      conversationId: activeConv?.conversation_id ?? null,
      sessionId: activeConv?.session_id ?? null,
      resetEpoch: db.getInboundResetEpoch(connection.connection_id, canonicalThreadKey),
    };
  };

  const sameOwnership = (
    a: SlackInboundOwnership | undefined,
    b: SlackInboundOwnership | null,
  ): boolean => Boolean(
    a
    && b
    && a.bindingId === b.bindingId
    && a.configVersion === b.configVersion
    && a.conversationId === b.conversationId
    && a.sessionId === b.sessionId
    && a.resetEpoch === b.resetEpoch,
  );

  const handleNormalizedMessage = async (
    thread: { id: string; isDM: boolean },
    message: {
      id: string;
      text: string;
      attachments?: ReadonlyArray<SlackInboundAttachment>;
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
    const replyThreadTs = isThreadReply ? rawThreadTs : null;
    const isSelf = message.author.isMe === true || message.author.isBot === true;
    const isSystemChange = subtype === 'message_changed' || subtype === 'message_deleted';

    const rawText = message.text ?? '';
    const effectiveText = thread.isDM ? rawText : rawText.replace(/^\s*<@[A-Z0-9]+>\s*/i, '');
    const rawAttachments = Array.isArray(message.attachments) ? message.attachments : [];
    const isExplicitCommand = /^[\s\u00a0\u3000]*[!/]/u.test(effectiveText);

    if (isSelf || isSystemChange || isExplicitCommand || rawAttachments.length === 0) {
      await onInbound({
        connectionId: connection.connection_id,
        platform: 'slack',
        workspaceId: rawTeam,
        channelId: decoded.channel,
        messageTs: rawTs,
        replyThreadTs,
        eventId,
        externalUserId: message.author.userId,
        text: rawText,
        isDM: thread.isDM,
        isSelf,
        isSystemChange,
      });
      return;
    }

    // Enforce authorization before fetching any attachment bytes from Slack CDN.
    const startOwner = readOwnership(rawTeam, decoded.channel, message.author.userId, thread.isDM);
    if (!startOwner) {
      await onInbound({
        connectionId: connection.connection_id,
        platform: 'slack',
        workspaceId: rawTeam,
        channelId: decoded.channel,
        messageTs: rawTs,
        replyThreadTs,
        eventId,
        externalUserId: message.author.userId,
        text: rawText,
        isDM: thread.isDM,
        isSelf,
        isSystemChange,
      });
      return;
    }

    const cachedRaw = db.getInboundMediaSnapshot(connection.connection_id, rawTs);
    let cachedPayload: CachedSlackInboundPayload | null = null;
    if (cachedRaw) {
      try {
        const parsed = JSON.parse(cachedRaw) as CachedSlackInboundPayload;
        if (!sameOwnership(parsed.owner, startOwner)) {
          db.deleteInboundMediaSnapshot(connection.connection_id, rawTs);
          return;
        }
        cachedPayload = parsed;
      } catch {
        db.deleteInboundMediaSnapshot(connection.connection_id, rawTs);
      }
    }

    let payload: CachedSlackInboundPayload;
    let permanentFailureNotice: string | null = null;
    if (cachedPayload) {
      payload = cachedPayload;
    } else {
      const downloaded = await readSlackInboundAttachments(effectiveText, rawAttachments);
      permanentFailureNotice = downloaded.permanentFailureNotice;
      payload = {
        text: downloaded.text,
        attachments: downloaded.attachments,
        hasFileAttachment: downloaded.hasFileAttachment,
      };
    }

    const afterOwner = readOwnership(rawTeam, decoded.channel, message.author.userId, thread.isDM);
    if (!afterOwner || !sameOwnership(startOwner, afterOwner)) {
      if (cachedPayload) {
        db.deleteInboundMediaSnapshot(connection.connection_id, rawTs);
      } else {
        await removeStagedAttachmentFiles(payload.attachments, 'ownership_changed');
      }
      return;
    }

    if (permanentFailureNotice) {
      await postSlackMessage(adapter, {
        channelId: decoded.channel,
        threadTs: replyThreadTs,
        markdown: permanentFailureNotice,
      }).catch(() => console.warn('[IM] Could not deliver Slack attachment failure notice.'));
      return;
    }

    const hasInstruction = Boolean(effectiveText.trim());
    if (!payload.text && payload.attachments.length === 0) {
      return;
    }
    if (!cachedPayload && payload.attachments.length > 0) {
      payload.owner = afterOwner;
      db.saveInboundMediaSnapshot(connection.connection_id, rawTs, JSON.stringify(payload));
    }

    let inboundResult: { accepted: boolean; reason?: string } | void;
    try {
      inboundResult = await onInbound({
        connectionId: connection.connection_id,
        platform: 'slack',
        workspaceId: rawTeam,
        channelId: decoded.channel,
        messageTs: rawTs,
        replyThreadTs,
        eventId,
        externalUserId: message.author.userId,
        text: payload.text,
        hasInstruction,
        hasFileAttachment: payload.hasFileAttachment,
        attachmentCount: payload.attachments.length,
        isDM: thread.isDM,
        isSelf,
        isSystemChange,
      });
    } catch (error) {
      if (!cachedPayload && payload.attachments.length > 0) {
        db.deleteInboundMediaSnapshot(connection.connection_id, rawTs);
        await removeStagedAttachmentFiles(payload.attachments, 'inbound_error');
      }
      throw error;
    }

    if (!cachedPayload && payload.attachments.length > 0 && inboundResult && !inboundResult.accepted) {
      db.deleteInboundMediaSnapshot(connection.connection_id, rawTs);
      await removeStagedAttachmentFiles(payload.attachments, `inbound_rejected:${inboundResult.reason ?? 'unknown'}`);
    }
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
      db,
      onInbound,
      state: new SqliteImStateAdapter(db, connection.connection_id),
      createAdapter: slackOverrides?.createAdapter,
      fileTransport: slackOverrides?.fileTransport,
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
    // Write under a fresh credentialRef so a subsequent DB error (e.g. UNIQUE conflict)
    // never clobbers the live credential on disk; caller deletes the old ref after commit.
    const saved = credentials.saveSlackCredentials({
      botToken: draft.botToken,
      appToken: draft.appToken,
      signingSecret: draft.signingSecret,
    });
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
