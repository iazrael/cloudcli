/**
 * Static registry of IM platform drivers and capability declarations.
 *
 * Centralizes all platform-specific behavior behind `ImPlatformDriver` and
 * `ImPlatformCapabilities` so generic IM services (router, dispatcher,
 * connection manager, connection service, MCP, database) never branch on
 * platform names directly.
 *
 * Consumers: all generic services under `server/modules/im-channels/` and tests.
 */

import type {
  ImConnectionRow,
  ImConnectionTestResult,
  ImInboundEvent,
  ImPlatform,
} from '@/shared/types.js';

import type { ImCredentialsService } from './im-credentials.service.js';
import type { ImDatabaseService } from './im-database.service.js';
import { slackPlatformDriver } from './im-slack-transport.service.js';
import { weixinPlatformDriver } from './im-weixin-transport.service.js';

export type ImOutboundSendInput = {
  channelId: string;
  threadTs: string | null;
  markdown: string;
  /** Persistent outbox identity for idempotent ordered delivery. */
  sendId?: string;
  attachment?: { kind: 'image' | 'file' | 'voice' | 'video'; filename: string; mimeType: string; data: string };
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
  media?: Partial<Record<NonNullable<ImOutboundSendInput['attachment']>['kind'], 'native' | 'file'>>;
  start(): Promise<void>;
  stop(): Promise<void>;
  postMessage(input: ImOutboundSendInput): Promise<ImOutboundSendResult>;
  editMessage(input: ImOutboundEditInput): Promise<ImOutboundSendResult>;
  addReaction?(input: ImReactionInput): Promise<{ ok: boolean; error?: string }>;
  removeReaction?(input: ImReactionInput): Promise<{ ok: boolean; error?: string }>;
  startTyping?(channelId: string): Promise<void>;
  stopTyping?(channelId: string): Promise<void>;
};

export type ImPlatformDriverOverridesMap = Partial<Record<ImPlatform, unknown>>;

export type ImManualConnectionCreateInput = {
  displayName?: string;
  workspaceId?: string;
  externalInstallationId?: string;
  credentials: Record<string, string | undefined>;
};

export type ImPreparedManualConnection = {
  displayName: string;
  workspaceId: string;
  externalInstallationId: string;
  credentialRef: string;
  credentialMask: string;
};

export type ImPreparedManualCredentialPatch = {
  credentialRef: string;
  credentialMask: string;
  credentialsUpdated: boolean;
};

export type ImPlatformCapabilities = {
  /** Whether the platform supports message emoji reactions (eyes / thinking / ok / x). */
  reactions: boolean;
  /** Whether the platform supports in-place message editing for streaming previews. */
  streamingPreview: boolean;
  /** Whether committed prose is flushed as standalone progress messages on tool/approval barriers. */
  progressOnBarrier: boolean;
  /** Whether the platform supports typing indicator keepalives. */
  typingIndicator: boolean;
  /** Whether final replies are split into chunks by the dispatcher or kept whole for the transport. */
  finalReplyChunking: 'dispatcher' | 'transport';
  /** Whether plain-message ingress debounce happens in the transport or in `im_inbox.dispatch_after`. */
  ingressDebounce: 'inbox' | 'transport';
  /** Push platforms notify on queue full; cursor/pull platforms throw so the transport retries. */
  inboundBackpressure: 'notify_queue_full' | 'throw_to_retry';
  /** Whether an outbox row stuck in `sending` across a crash becomes `uncertain` instead of `pending`. */
  uncertainOnMidSendCrash: boolean;
  /** Whether stale SDK lease locks (`conn:<id>:lock`) are cleared on startup after acquiring the DB lock. */
  releaseSdkLockOnStartup: boolean;
  /** Whether `transport.start()` reports actual connectivity asynchronously instead of synchronously. */
  reportsConnectedAsync: boolean;
  /** Who may view and manage connections on this platform. */
  accessPolicy: 'any_user' | 'installation_owner_only';
  /** Whether bindings and credentials can be edited manually or only via verified login flow. */
  identityManagement: 'manual' | 'verified_login_only';
  /** Optional upload permission scope name reported by `cloudcli-im-capabilities` MCP tool. */
  uploadScopeName?: string;
};

type ImInboundAck = { accepted: boolean; reason?: string } | void;

type ImPlatformTransportCreateContext = {
  connection: ImConnectionRow;
  credentials: ImCredentialsService;
  db: ImDatabaseService;
  onInbound: (event: ImInboundEvent) => Promise<ImInboundAck>;
  onUnexpectedDisconnect: () => void;
  overrides?: unknown;
};

type ImPlatformTestContext = {
  credentials: ImCredentialsService;
  overrides?: unknown;
};

export type ImPlatformDriver = {
  readonly platform: ImPlatform;
  readonly displayName: string;
  readonly capabilities: ImPlatformCapabilities;
  createTransport(context: ImPlatformTransportCreateContext): Promise<ImPlatformTransport> | ImPlatformTransport;
  formatStartError(error: unknown): string;
  testConnection(connection: ImConnectionRow, context: ImPlatformTestContext): Promise<ImConnectionTestResult>;
  testDraftCredentials?(
    draft: Record<string, string | undefined>,
    context: ImPlatformTestContext,
  ): Promise<ImConnectionTestResult>;
  prepareManualConnectionCreate?(
    input: { botName: string; payload: ImManualConnectionCreateInput },
    context: ImPlatformTestContext,
  ): Promise<ImPreparedManualConnection>;
  prepareManualConnectionUpdate?(
    input: { existing: ImConnectionRow; credentials: Record<string, string | undefined> },
    context: { credentials: ImCredentialsService },
  ): ImPreparedManualCredentialPatch;
  loadInboundAttachments(db: ImDatabaseService, connectionId: string, sourceKeys: readonly string[], maxAttachments: number): unknown[];
  cleanupConnectionStorage?(db: ImDatabaseService, connectionId: string): void;
};

const DRIVERS: ReadonlyMap<ImPlatform, ImPlatformDriver> = new Map<ImPlatform, ImPlatformDriver>([
  [slackPlatformDriver.platform, slackPlatformDriver],
  [weixinPlatformDriver.platform, weixinPlatformDriver],
]);

/**
 * Resolves the registered platform driver for `platform`, or `null` if unsupported.
 * Consumers: generic IM services and tests.
 */
export function getImPlatformDriver(platform: ImPlatform): ImPlatformDriver | null {
  return DRIVERS.get(platform) ?? null;
}

/**
 * Lists all registered IM platform drivers.
 * Consumers: tests and startup/recovery helpers.
 */
export function listImPlatformDrivers(): readonly ImPlatformDriver[] {
  return [...DRIVERS.values()];
}

/**
 * Lists all registered platform identifiers as a non-empty tuple for schema validation.
 * Consumers: `im-connection.service.ts`.
 */
export function listRegisteredImPlatformIds(): [ImPlatform, ...ImPlatform[]] {
  const ids = [...DRIVERS.keys()];
  if (ids.length === 0) {
    throw new Error('No IM platform drivers registered.');
  }
  return ids as [ImPlatform, ...ImPlatform[]];
}

/**
 * Resolves the default platform supporting manual credential creation.
 * Consumers: `im-connection.service.ts`.
 */
export function getDefaultManualImPlatform(): ImPlatform {
  for (const driver of DRIVERS.values()) {
    if (driver.capabilities.identityManagement === 'manual') {
      return driver.platform;
    }
  }
  return listRegisteredImPlatformIds()[0];
}

/**
 * Returns platforms whose boolean capability flag is enabled.
 * Consumers: `im-database.service.ts` startup lock cleanup and crash recovery.
 */
export function listImPlatformsWithCapability(
  flag: 'releaseSdkLockOnStartup' | 'uncertainOnMidSendCrash',
): ImPlatform[] {
  const result: ImPlatform[] = [];
  for (const driver of DRIVERS.values()) {
    if (driver.capabilities[flag]) {
      result.push(driver.platform);
    }
  }
  return result;
}
