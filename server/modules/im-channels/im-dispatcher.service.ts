/**
 * Durable IM turn dispatcher and Outbox delivery worker.
 *
 * Responsibilities:
 * - Startup crash recovery (`recoverAfterRestart`): requeues unlaunched items,
 *   marks mid-run (`engine_launched = 1`) items as `needs_reconciliation` without
 *   auto-rerunning side-effecting prompts, and resumes pending outbox delivery.
 * - Per-`botId` single-flight scheduling via `botsRuntime.runRegistry.tryAcquire`
 *   + `onReleased` wakeup (never occupies `runExclusive` wait queues that would
 *   block Web interactive sends) and checks `hasBackgroundWork`/`hasSessionWork`
 *   before launching to avoid `PROVIDER_INPUT_DEFERRED` false failures.
 * - Cross-DB orphan session guard: rolls back newly created Bot sessions if
 *   persisting `im_conversations` fails.
 * - Aggregates visible main-timeline assistant text by `outbound.id`, emits
 *   approval & `bot_profile_propose` notices, and chunks replies according to
 *   each platform driver's declared `finalReplyChunking` capability.
 *
 * Consumers: `server/modules/im-channels/index.ts` and module tests.
 */

import { assertProviderNotRetired, isRetiredProvider, PROVIDER_RETIRED_MESSAGE } from '@/shared/index.js';
import { randomUUID } from 'node:crypto';

import { botsService, resolveImPermissionCeiling } from '@/modules/bots/index.js';
import type { BotsRuntime } from '@/modules/bots/index.js';
import { projectsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import {
  abortDetachedChatTurn,
  chatRunRegistry,
  runDetachedChatTurn,
} from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import type { ImConnectionRow, ImInboxRow, NormalizedMessage } from '@/shared/types.js';
import { collectImInboxSourceKeys, getErrorCode, hasVisibleText, resolveImConnectionModelTarget } from '@/shared/utils.js';

import type { ImCommandRouter } from './im-command-router.service.js';
import type { ImConnectionManager } from './im-connection-manager.service.js';
import type { ImDatabaseService } from './im-database.service.js';
import type { ImMetricsService } from './im-metrics.service.js';
import { splitReadableMessage } from './im-message-segments.js';
import { createImMcp } from './im-mcp.service.js';
import { getImPlatformDriver } from './im-platform-registry.service.js';

const IM_DEFAULT_SAFE_CHUNK_CHARS = 3500;
/**
 * Reading-friendly segment bounds for dispatcher-chunked IM replies and `/btw`
 * answers: larger than phone-bubble limits, far below the 3500-char hard cap.
 * Consumers: `im-dispatcher.service.ts` and `im-conversation-router.service.ts`.
 */
export const IM_DEFAULT_SEGMENT_LIMITS = { min: 200, target: 1000, max: IM_DEFAULT_SAFE_CHUNK_CHARS };
const OUTBOX_MAX_ATTEMPTS = 8;
const DEFAULT_OUTBOX_RATE_LIMIT_MAX_WINDOW_MS = 30 * 60_000;
const OUTBOX_POLL_INTERVAL_MS = 2000;
const INBOX_SWEEP_INTERVAL_MS = 3000;
const BUSY_RESWEEP_DELAY_MS = 1000;
const CHANNEL_UNREACHABLE_ERROR_RE = /\b(invalid_auth|account_inactive|token_revoked|channel_not_found|not_in_channel|missing_scope)\b/i;
const DEFAULT_PREVIEW_THROTTLE_MS = 1500;
const DEFAULT_INTERRUPT_COOLDOWN_MS = 1000;
const DEFAULT_MAX_AUTO_INTERRUPTS = 3;
const COALESCE_BOUNCE_REASON = 'COALESCE_WITH_NEWER_MESSAGE';
const INBOUND_MAX_ATTACHMENTS = 20;
const BARRIER_PROGRESS_MIN_CHARS = 20;
const BARRIER_PROGRESS_MIN_INTERVAL_MS = 10_000;
const BARRIER_PROGRESS_MAX_MESSAGES = 4;
const RETENTION_SWEEP_INTERVAL_MS = 6 * 60 * 60 * 1000;

type ActiveImTurn = {
  inboxId: string;
  botId: string;
  sessionId: string;
  runId: string | null;
  principalUserId: number;
  configVersion: number;
  coalesceBarrier: number;
  engineLaunched: boolean;
  /** True once the turn enters tool execution, approval, progress emission, or tool outbound delivery. */
  hasEnteredExecution: boolean;
  startedAt: number;
  supersededCount: number;
  abortInFlight: boolean;
  queuedNoticeSent: boolean;
};

function makeConversationKey(connectionId: string, canonicalThreadKey: string): string {
  return `${connectionId}:${canonicalThreadKey}`;
}

/**
 * Centralizes per-conversation turn tracking, phase-aware supersede state,
 * auto-interrupt counters, and cooldown timers so normal settlement, `/stop`,
 * and shutdown always transition interrupt state consistently.
 */
function createTurnInterruptTracker() {
  const activeTurns = new Map<string, ActiveImTurn>();
  const supersededInboxIds = new Set<string>();
  const pendingSupersededCounts = new Map<string, number>();
  const cooldownTimers = new Map<string, ReturnType<typeof setTimeout>>();

  const clearCooldown = (convKey: string): void => {
    const timer = cooldownTimers.get(convKey);
    if (timer) {
      clearTimeout(timer);
      cooldownTimers.delete(convKey);
    }
  };

  return {
    get: (convKey: string): ActiveImTurn | undefined => activeTurns.get(convKey),
    has: (convKey: string): boolean => activeTurns.has(convKey),
    getPendingSupersededCount: (convKey: string): number => pendingSupersededCounts.get(convKey) ?? 0,
    register(convKey: string, turn: ActiveImTurn): void {
      activeTurns.set(convKey, turn);
    },
    unregister(convKey: string, inboxId: string): void {
      clearCooldown(convKey);
      if (activeTurns.get(convKey)?.inboxId === inboxId) {
        activeTurns.delete(convKey);
      }
    },
    scheduleCooldown(convKey: string, delayMs: number, onReady: () => void): void {
      if (cooldownTimers.has(convKey)) return;
      const timer = setTimeout(() => {
        cooldownTimers.delete(convKey);
        onReady();
      }, Math.max(0, delayMs));
      timer.unref?.();
      cooldownTimers.set(convKey, timer);
    },
    clearCooldown,
    beginSupersede(turn: ActiveImTurn): void {
      turn.abortInFlight = true;
      supersededInboxIds.add(turn.inboxId);
    },
    finishSupersede(convKey: string, turn: ActiveImTurn, aborted: boolean): void {
      if (aborted) {
        clearCooldown(convKey);
        // Only carry the auto-interrupt count forward if this supersede wasn't overridden by /stop.
        if (supersededInboxIds.has(turn.inboxId)) {
          pendingSupersededCounts.set(convKey, turn.supersededCount + 1);
        }
      } else {
        supersededInboxIds.delete(turn.inboxId);
        turn.abortInFlight = false;
      }
    },
    consumeSuperseded(inboxId: string): boolean {
      return supersededInboxIds.delete(inboxId);
    },
    clearTurnOutcome(convKey: string, inboxId: string): void {
      supersededInboxIds.delete(inboxId);
      pendingSupersededCounts.delete(convKey);
    },
    resetForStop(convKey: string): void {
      clearCooldown(convKey);
      pendingSupersededCounts.delete(convKey);
      const current = activeTurns.get(convKey);
      if (current) {
        supersededInboxIds.delete(current.inboxId);
      }
    },
    clearAll(): void {
      for (const timer of cooldownTimers.values()) {
        clearTimeout(timer);
      }
      cooldownTimers.clear();
      activeTurns.clear();
      supersededInboxIds.clear();
      pendingSupersededCounts.clear();
    },
  };
}

const APPROVAL_SUMMARY_MAX_CHARS = 160;
const APPROVAL_PRIMARY_KEYS = [
  'command',
  'CommandLine',
  'cmd',
  'file_path',
  'path',
  'TargetFile',
  'filePath',
  'url',
  'query',
  'description',
] as const;

const MASKED_CREDENTIAL = '***';
// Segment names that mark a key as carrying a credential. `GITHUB_TOKEN`, `--db-password`,
// `apiKey`, `PGPASSWORD` and `Authorization` resolve to one of these (or end with a suffix);
// `author` and `tokenizer` do not.
const CREDENTIAL_KEY_SEGMENTS = [
  'token', 'password', 'passwd', 'pwd', 'secret', 'auth', 'authorization', 'credential',
  'signature', 'apikey', 'accesskey', 'privatekey', 'sessionkey', 'pass',
] as const;
const CREDENTIAL_KEY_SUFFIXES = ['password', 'token', 'secret', 'credential', 'signature', 'apikey', 'privatekey', 'accesskey'] as const;
// A bare `key` counts as a credential unless the segment before it plainly names something
// else, so `AZURE_STORAGE_KEY` and `--upload-key` are masked while `--sort-key` and
// `--host-key` stay readable.
const PLAIN_KEY_PREFIXES = [
  'mode', 'file', 'path', 'format', 'map', 'ring', 'board', 'space', 'chain', 'layout',
  'primary', 'foreign', 'sort', 'partition', 'public', 'exchange', 'escape', 'host',
] as const;
// Tools whose short flag always is a password, plus `docker login -p`. Everywhere else a bare
// `-p` or `-a` is a port, a path flag or an archive flag, so that rule is keyed on the command
// word of each simple command.
const SHORT_PASSWORD_FLAGS: Record<string, string> = {
  sshpass: 'p', mysql: 'p', mysqldump: 'p', mongo: 'p', mongosh: 'p', 'redis-cli': 'a',
};

/**
 * Whether a key's name marks its value as a credential. Only the final segment counts:
 * `dbPassword`, `X-Auth` and `--api-key` carry the credential itself, while
 * `PasswordAuthentication`, `--no-auth-warning` and `--token-file` name something else.
 */
function isCredentialKey(key: string): boolean {
  const segments = key.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  const last = segments[segments.length - 1];
  if (!last) {
    return false;
  }
  if (last === 'key') {
    return !(PLAIN_KEY_PREFIXES as readonly string[]).includes(segments[segments.length - 2] ?? '');
  }
  return (CREDENTIAL_KEY_SEGMENTS as readonly string[]).includes(last)
    || CREDENTIAL_KEY_SUFFIXES.some((suffix) => last.endsWith(suffix));
}

function unquote(value: string): string {
  const first = value[0];
  return value.length > 1 && (first === '"' || first === "'") && value[value.length - 1] === first
    ? value.slice(1, -1)
    : value;
}

function maskValue(value: string, masked: string): string {
  const quote = unquote(value) === value ? '' : value[0];
  return quote ? `${quote}${masked}${quote}` : masked;
}

/**
 * Masks `key=value`, `key: value` and `--flag value` pairs whose key names a credential.
 * A plain outer key can wrap a real one (`--from-literal=password=abc`), so its value is scanned again.
 */
function maskCredentialPairs(text: string): string {
  // A quoted key only counts between its own quotes (a JSON key), so `"$PWD":/work` is not one.
  const masked = text.replace(
    /((?:(?<=["'])[A-Za-z0-9_.-]+["'])|[A-Za-z0-9_.-]+)(\s*[=:]\s*)("[^"]*"|'[^']*'|(?:Bearer|Basic|Token)\s+[^\s"']+|[^\s"'&,;|]+)/gi,
    (match, key: string, separator: string, value: string) => {
      if (isCredentialKey(key)) {
        return `${key}${separator}${maskValue(value, MASKED_CREDENTIAL)}`;
      }
      const inner = unquote(value);
      const maskedInner = maskCredentialPairs(inner);
      return maskedInner === inner ? match : `${key}${separator}${maskValue(value, maskedInner)}`;
    },
  );
  return masked.replace(
    /(--?[A-Za-z0-9][A-Za-z0-9_-]*)(\s+)("[^"]*"|'[^']*'|[^\s<>-][^\s]*)/g,
    (match, flag: string, gap: string, value: string) => (
      isCredentialKey(flag) ? `${flag}${gap}${maskValue(value, MASKED_CREDENTIAL)}` : match
    ),
  );
}

/**
 * Masks the always-password short flag (`mysql -p<password>`, `redis-cli -a <password>`,
 * `docker login -p`) for the tools that have one. The command word is read per simple
 * command, after any `VAR=value` prefix.
 */
function maskShortPasswordFlags(text: string): string {
  return text.split(/(\|\||&&|[|;])/).map((part) => {
    const words = part.match(/[^\s]+/g) ?? [];
    let first = 0;
    while (first < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[first]!)) first += 1;
    const command = (words[first] ?? '').split('/').pop()!.toLowerCase();
    const flag = SHORT_PASSWORD_FLAGS[command]
      ?? (command === 'docker' && words[first + 1]?.toLowerCase() === 'login' ? 'p' : '');
    if (!flag) {
      return part;
    }
    // The flag has to start a word, so the `-a` inside `--no-auth-warning` is left alone.
    return part.replace(new RegExp(`(?<=^|\\s)(-${flag})(\\s*)([^\\s-][^\\s]*)`, 'g'), `$1$2${MASKED_CREDENTIAL}`);
  }).join('');
}

// `Bearer dXNlcjpwYXNz` carries a credential; `Token refresh` is prose.
function looksLikeCredential(value: string): boolean {
  return value.length >= 20 || /\d/.test(value) || /[A-Z]/.test(value.slice(1));
}

/**
 * Replaces credential-shaped fragments of a command summary with `***`, so an IM approval
 * notice rarely carries a live secret. Rule-based and conservative by design: common
 * `key=value` / `key: value` / `--flag value` spellings, `Bearer`/`Basic`/`Token` schemes,
 * URL passwords, `-u`/`--user user:password`, the bare `-p` of a few database and SSH tools,
 * and a few well-known token prefixes. Whatever it does not recognise passes through
 * unchanged, so it is a guard rail, not a guarantee.
 * Consumers: `formatApprovalInputSummary` in this file and unit tests.
 */
export function maskCredentialLikeText(text: string): string {
  // The bare `-p` pass runs first: once `-pSecret` is `-p***`, the pair rule can no longer
  // misread it as a long option named `psecret` and mask the argument after it.
  return maskCredentialPairs(maskShortPasswordFlags(text))
    // Outside a `key:` context the scheme word counts only when capitalised and the value looks
    // encoded, so prose such as "token refresh" is left alone.
    .replace(/\b(Bearer|Basic|Token)\s+([A-Za-z0-9\-._~+/=]{4,})/g, (match, scheme: string, credential: string) => (
      looksLikeCredential(credential) ? `${scheme} ${MASKED_CREDENTIAL}` : match
    ))
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:)([^\s@/]+)@/gi, `$1${MASKED_CREDENTIAL}@`)
    // A numeric user is a uid:gid pair (`docker run -u 1000:1000`), not a password.
    .replace(/(\s(?:-u|--user)\s*[= ]\s*)([^\s:0-9][^\s:]*):([^\s@]+)(?=\s|@|$)/g, `$1$2:${MASKED_CREDENTIAL}`)
    .replace(
      /\b(?:sk-[A-Za-z0-9_-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{5,})/g,
      MASKED_CREDENTIAL,
    );
}

function formatApprovalInputSummary(input: unknown): string | null {
  let raw = '';
  if (typeof input === 'string') {
    raw = input;
  } else if (input && typeof input === 'object' && !Array.isArray(input)) {
    const record = input as Record<string, unknown>;
    for (const key of APPROVAL_PRIMARY_KEYS) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) {
        raw = value;
        break;
      }
    }
    if (!raw) {
      const keys = Object.keys(record);
      if (keys.length > 0) {
        try {
          raw = JSON.stringify(record);
        } catch {
          console.warn('[IM] Could not serialize the command summary.');
          raw = '';
        }
      }
    }
  }
  const compact = raw.replace(/\s+/g, ' ').replace(/`/g, "'").trim();
  if (!compact) return null;
  // Mask before truncating, so a credential the length limit would cut is still recognised.
  const masked = maskCredentialLikeText(compact);
  return masked.length > APPROVAL_SUMMARY_MAX_CHARS
    ? `${masked.slice(0, APPROVAL_SUMMARY_MAX_CHARS - 1)}…`
    : masked;
}

function buildPublicSessionUrl(sessionId: string): string | null {
  const base = process.env.CLOUDCLI_PUBLIC_URL?.trim();
  if (!base) {
    return null;
  }
  if (!/^https?:\/\//i.test(base)) {
    return null;
  }
  return `${base.replace(/\/+$/, '')}/session/${encodeURIComponent(sessionId)}`;
}

/**
 * Accumulates visible main-timeline assistant prose across all provider streaming
 * shapes (`stream_delta`, `stream_end`, finalized `text`, and `tool_use` barriers)
 * without duplicating text when finalized `text` supersedes an in-flight stream.
 *
 * Consumers: `im-dispatcher.service.ts` and unit tests.
 */
export function createImTurnTextAccumulator() {
  const segments: Array<{ key: string; text: string; syntheticStream: boolean }> = [];
  const flushedKeys = new Set<string>();
  let activeStream = '';
  let lastClosedStreamKey: string | null = null;
  let streamSeq = 0;

  const commitActiveStream = (): void => {
    const trimmed = activeStream.trim();
    if (!trimmed) {
      activeStream = '';
      return;
    }
    streamSeq += 1;
    const key = `__stream_${streamSeq}`;
    segments.push({ key, text: trimmed, syntheticStream: true });
    lastClosedStreamKey = key;
    activeStream = '';
  };

  return {
    appendStreamDelta(delta: string): boolean {
      if (!delta) {
        return false;
      }
      activeStream += delta;
      return hasVisibleText(activeStream);
    },

    endStreamSegment(): void {
      commitActiveStream();
    },

    upsertFinalText(rowKey: string, content: string): boolean {
      if (flushedKeys.has(rowKey)) {
        return false;
      }
      const trimmed = content.trim();
      if (!trimmed) {
        return false;
      }
      // Finalized `text` supersedes the live `stream_delta` buffer for this message block.
      activeStream = '';
      const existingIndex = segments.findIndex((seg) => seg.key === rowKey);
      if (existingIndex >= 0) {
        segments[existingIndex] = { key: rowKey, text: trimmed, syntheticStream: false };
        lastClosedStreamKey = null;
        return true;
      }
      if (lastClosedStreamKey) {
        const closedIndex = segments.findIndex(
          (seg) => seg.key === lastClosedStreamKey && seg.syntheticStream,
        );
        if (closedIndex >= 0) {
          segments[closedIndex] = { key: rowKey, text: trimmed, syntheticStream: false };
          lastClosedStreamKey = null;
          return true;
        }
      }
      segments.push({ key: rowKey, text: trimmed, syntheticStream: false });
      lastClosedStreamKey = null;
      return true;
    },

    markNonTextBarrier(): void {
      commitActiveStream();
      lastClosedStreamKey = null;
    },

    drainCommitted(options?: { minChars?: number }): string | null {
      const combined = segments.map((seg) => seg.text).filter((text) => text.length > 0).join('\n\n').trim();
      if (!combined) {
        return null;
      }
      if (options?.minChars !== undefined && combined.length < options.minChars) {
        return null;
      }
      for (const seg of segments) {
        if (!seg.syntheticStream) {
          flushedKeys.add(seg.key);
        }
      }
      segments.length = 0;
      lastClosedStreamKey = null;
      return combined;
    },

    getSegmentCount(): number {
      return segments.length;
    },

    getAggregatedText(): string {
      const parts = segments.map((seg) => seg.text).filter((text) => text.length > 0);
      const live = activeStream.trim();
      if (live) {
        parts.push(live);
      }
      return parts.join('\n\n').trim();
    },
  };
}

/**
 * Creates the durable IM turn dispatcher & Outbox delivery worker.
 * Consumers: `server/modules/im-channels/index.ts` and module tests.
 */
export function createImDispatcher(dependencies: {
  mcpPort?: () => number;
  db: ImDatabaseService;
  commandRouter: ImCommandRouter;
  connectionManager: ImConnectionManager;
  botsRuntime: BotsRuntime;
  runtime: ProviderRuntimeGateway;
  metrics?: ImMetricsService;
  /** Throttle interval in ms for best-effort in-flight streaming preview edits (default 1500ms; 0 disables). */
  previewThrottleMs?: number;
  /** Minimum elapsed ms after engine launch before an automatic phase-aware interrupt may fire (default 1000ms). */
  interruptCooldownMs?: number;
  /** Max consecutive automatic interrupts per conversation before falling back to queueing (default 3). */
  maxAutoInterrupts?: number;
  /** Maximum age (ms) an outbox row may stay rate-limited before failing permanently (default 30 min). */
  outboxRateLimitMaxWindowMs?: number;
  /** Injectable test hook to simulate crash/conflict while persisting `im_conversations`. */
  onBeforePersistConversation?: (sessionId: string) => void;
}) {
  const previewThrottleMs = dependencies.previewThrottleMs ?? DEFAULT_PREVIEW_THROTTLE_MS;
  const interruptCooldownMs = dependencies.interruptCooldownMs ?? DEFAULT_INTERRUPT_COOLDOWN_MS;
  const maxAutoInterrupts = dependencies.maxAutoInterrupts ?? DEFAULT_MAX_AUTO_INTERRUPTS;
  const outboxRateLimitMaxWindowMs = dependencies.outboxRateLimitMaxWindowMs ?? DEFAULT_OUTBOX_RATE_LIMIT_MAX_WINDOW_MS;
  const activeBotDispatchers = new Set<string>();
  const busyResweepTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const activeOutboxConnections = new Set<string>();
  const turnInterrupts = createTurnInterruptTracker();
  let outboxTimer: ReturnType<typeof setInterval> | null = null;
  let inboxSweepTimer: ReturnType<typeof setInterval> | null = null;
  let dispatchAfterTimer: ReturnType<typeof setTimeout> | null = null;
  let retentionTimer: ReturnType<typeof setInterval> | null = null;
  let unsubscribeBotReleased: (() => void) | null = null;
  let stopped = false;
  const imMcp = createImMcp();

  const sweepAwaitingInstructionReminders = (): void => {
    if (stopped || !dependencies.db.isHealthy()) {
      return;
    }
    const activeConnectionIds = dependencies.connectionManager.listActiveConnectionIds();
    if (activeConnectionIds.length === 0) {
      return;
    }
    const dueRows = dependencies.db.claimDueAwaitingInstructionReminders(activeConnectionIds);
    for (const row of dueRows) {
      const auth = isUserAuthorizedForDelivery(
        row.connection_id,
        row.external_user_id,
        row.principal_user_id,
      );
      if (!auth.ok || auth.connection.config_version !== row.config_version_at_accept) {
        continue;
      }
      const existingConv = dependencies.db.getConversationByKey(
        row.connection_id,
        row.canonical_thread_key,
      );
      const activeSessionId = existingConv?.status === 'active' ? existingConv.session_id : null;
      if ((row.session_id ?? null) !== activeSessionId) {
        continue;
      }
      void dependencies.connectionManager
        .postMessage(row.connection_id, {
          channelId: row.channel_id,
          threadTs: row.reply_thread_ts,
          markdown: '已收到文件。你想让我怎么处理？请发一条文字说明。',
          sendId: `files:${row.inbox_id}`,
        })
        .then((res) => {
          if (!res.ok) {
            console.warn('[ImDispatcher] Could not deliver awaiting-instruction reminder:', res.error);
          }
        })
        .catch(() => {
          console.warn('[ImDispatcher] Could not deliver awaiting-instruction reminder.');
        });
    }
  };

  const scheduleNextDispatchWakeup = (): void => {
    if (dispatchAfterTimer) {
      clearTimeout(dispatchAfterTimer);
      dispatchAfterTimer = null;
    }
    if (stopped || !dependencies.db.isHealthy()) {
      return;
    }
    const nextAt = dependencies.db.getNextPendingDispatchAfter();
    if (nextAt === null) {
      return;
    }
    const delayMs = Math.max(0, nextAt - Date.now());
    dispatchAfterTimer = setTimeout(() => {
      dispatchAfterTimer = null;
      if (stopped || !dependencies.db.isHealthy()) {
        return;
      }
      sweepAwaitingInstructionReminders();
      for (const botId of dependencies.db.listBotIdsWithQueuedInbox()) {
        poke(botId);
      }
      scheduleNextDispatchWakeup();
    }, delayMs);
    dispatchAfterTimer.unref?.();
  };

  const verifyExecutionPreconditions = (
    inbox: ImInboxRow,
  ): {
    ok: true;
    connection: ImConnectionRow;
    bot: NonNullable<ReturnType<typeof botsService.getBotById>>;
  } | { ok: false; code: string; reason: string } => {
    const connection = dependencies.db.getConnectionById(inbox.connection_id);
    if (!connection || connection.enabled !== 1) {
      return { ok: false, code: 'CONNECTION_DISABLED', reason: 'IM connection was disabled or deleted.' };
    }
    if (connection.config_version !== inbox.config_version_at_accept) {
      return {
        ok: false,
        code: 'CONNECTION_CONFIG_CHANGED',
        reason: 'IM connection configuration changed before this message started; please resend.',
      };
    }
    const binding = dependencies.db.findActiveBinding(
      connection.connection_id,
      inbox.workspace_id,
      inbox.external_user_id,
    );
    if (!binding || binding.principal_user_id !== inbox.principal_user_id) {
      return { ok: false, code: 'USER_UNBOUND', reason: 'External user authorization was revoked.' };
    }
    if (!userDb.getUserById(inbox.principal_user_id)) {
      return { ok: false, code: 'USER_INACTIVE', reason: 'CloudCLI user account is inactive.' };
    }
    const bot = botsService.getBotById(inbox.bot_id);
    if (!bot || bot.status !== 'active') {
      return { ok: false, code: 'BOT_INACTIVE', reason: 'Target Bot is archived or deleted.' };
    }
    const project = projectsDb.getProjectPath(bot.projectPath);
    if (!project || project.isArchived) {
      return { ok: false, code: 'PROJECT_INACTIVE', reason: 'Target Bot project is archived or missing.' };
    }
    return { ok: true, connection, bot };
  };

  const isUserAuthorizedForDelivery = (
    connectionId: string,
    externalUserId: string | null,
    principalUserId: number | null,
  ): { ok: true; connection: ImConnectionRow } | { ok: false; reason: string } => {
    const connection = dependencies.db.getConnectionById(connectionId);
    if (!connection || connection.enabled !== 1) {
      return { ok: false, reason: 'Connection disabled or deleted.' };
    }
    const bot = botsService.getBotById(connection.bot_id);
    if (!bot || bot.status !== 'active') {
      return { ok: false, reason: 'Bot is inactive.' };
    }
    const caps = getImPlatformDriver(connection.platform)?.capabilities;
    if (!caps) {
      return { ok: false, reason: 'Unsupported IM platform.' };
    }
    const project = projectsDb.getProjectPath(bot.projectPath);
    if (!externalUserId || principalUserId === null || !project || project.isArchived) {
      return { ok: false, reason: 'IM identity or active project is missing.' };
    }
    const binding = dependencies.db.findActiveBinding(
      connection.connection_id,
      connection.workspace_id,
      externalUserId,
    );
    if (!binding || binding.principal_user_id !== principalUserId) {
      return { ok: false, reason: 'External user authorization was revoked.' };
    }
    if (!userDb.getUserById(binding.principal_user_id)) {
      return { ok: false, reason: 'CloudCLI user account is inactive.' };
    }
    return { ok: true, connection };
  };

  const resolveOrCreateConversationSession = (
    inbox: ImInboxRow,
    connection: ImConnectionRow,
    targetModel: ReturnType<typeof resolveImConnectionModelTarget>,
  ): string => {
    const existingConv = dependencies.db.getConversationByKey(
      connection.connection_id,
      inbox.canonical_thread_key,
    );
    if (existingConv && existingConv.status === 'active') {
      const existingSession = sessionsDb.getSessionById(existingConv.session_id);
      if (existingSession && !existingSession.isArchived && existingSession.bot_id === inbox.bot_id) {
        assertProviderNotRetired(existingSession.provider);
        if (existingSession.provider === targetModel.provider) {
          // Same engine: keep the conversation session alive and synchronize any model/effort
          // change onto `sessions` so Web views and resume paths reflect the channel target.
          if ((existingSession.model ?? null) !== targetModel.model) {
            sessionsDb.setSessionModel(existingSession.session_id, targetModel.model);
          }
          if ((existingSession.effort ?? null) !== targetModel.effort) {
            sessionsDb.setSessionEffort(existingSession.session_id, targetModel.effort);
          }
          return existingSession.session_id;
        }
        // Cross-engine change: CloudCLI sessions are immutable per provider, so retire the
        // old conversation slot, trigger immediate handoff consolidation into `.bot/episodes/`,
        // and create a fresh session on the new provider.
        dependencies.db.invalidateConversationById(existingConv.conversation_id);
        void dependencies.botsRuntime.autoConsolidator.triggerImmediate(
          inbox.bot_id,
          existingSession.session_id,
          'clear',
          { rescheduleOnDefer: true },
        );
      } else {
        dependencies.db.invalidateConversationById(existingConv.conversation_id);
      }
    }

    // Durable creation-intent before creating the Bot session (P2-4) so a hard crash
    // between `createVerifiedBotSession` and `im_conversations` commit can be cleaned up on restart.
    const plannedSessionId = randomUUID();
    dependencies.db.createSessionIntent({
      sessionId: plannedSessionId,
      connectionId: connection.connection_id,
      canonicalThreadKey: inbox.canonical_thread_key,
      botId: inbox.bot_id,
      inboxId: inbox.inbox_id,
    });

    let createdSessionId: string | null = null;
    try {
      const created = dependencies.botsRuntime.createVerifiedBotSession({
        botId: inbox.bot_id,
        sessionId: plannedSessionId,
        provider: targetModel.provider,
        model: targetModel.model,
        effort: targetModel.effort,
        permissionMode: connection.remote_permission_mode,
        permissionCeiling: connection.remote_permission_mode,
        sessionName: `${connection.display_name || 'IM'} · DM`,
        initialPrompt: (inbox.prompt_text ?? '').slice(0, 120),
      });
      createdSessionId = created.sessionId;
      dependencies.onBeforePersistConversation?.(created.sessionId);
      dependencies.db.commitSessionIntentWithConversation({
        sessionId: created.sessionId,
        connectionId: connection.connection_id,
        workspaceId: inbox.workspace_id,
        channelId: inbox.channel_id,
        conversationKind: 'dm',
        canonicalThreadKey: inbox.canonical_thread_key,
        botId: inbox.bot_id,
        existingConversation: Boolean(existingConv),
      });
      return created.sessionId;
    } catch (error) {
      if (createdSessionId) {
        try {
          sessionsDb.deleteSessionById(createdSessionId);
          dependencies.db.deleteSessionIntent(plannedSessionId);
        } catch (cleanupError) {
          console.error('[ImDispatcher] Orphan Bot session cleanup failed (retained intent for restart recovery):', {
            sessionId: createdSessionId,
            inboxId: inbox.inbox_id,
            cleanupError,
          });
        }
      } else {
        dependencies.db.deleteSessionIntent(plannedSessionId);
      }
      throw error;
    }
  };

  const handlePermanentOutboxFailure = (
    item: ReturnType<ImDatabaseService['claimDueOutbox']>[number],
    error: string,
    botId: string,
  ): void => {
    dependencies.metrics?.recordOutboxFailedPermanent(item.connection_id, botId);
    const outcome = dependencies.db.markOutboxFailedPermanent(item.outbox_id, error);
    const isFinalSegment = Boolean(outcome.segmentKey?.startsWith('final:'));
    const replyIncomplete = isFinalSegment && (outcome.cancelledRemainingCount > 0 || outcome.segmentKey !== 'final:0');
    if (!replyIncomplete || CHANNEL_UNREACHABLE_ERROR_RE.test(error)) {
      return;
    }
    const parentInbox = item.inbox_id.startsWith('ctrl_') ? null : dependencies.db.getInboxById(item.inbox_id);
    const externalUserId = item.external_user_id ?? parentInbox?.external_user_id ?? null;
    const principalUserId = item.principal_user_id ?? parentInbox?.principal_user_id ?? null;
    if (!isUserAuthorizedForDelivery(item.connection_id, externalUserId, principalUserId).ok) {
      return;
    }
    dependencies.db.enqueueOutboxIdempotent({
      inboxId: item.inbox_id,
      connectionId: item.connection_id,
      runId: item.run_id,
      segmentKey: 'delivery_incomplete_notice',
      channelId: item.channel_id,
      threadTs: item.thread_ts,
      externalUserId,
      principalUserId,
      contentMarkdown: '部分回复分段投递失败，为避免内容残缺已停止发送剩余分段，请前往 CloudCLI 查看完整回复。',
    });
  };

  const processOutboxForConnection = async (connectionId: string): Promise<void> => {
    if (stopped || activeOutboxConnections.has(connectionId) || !dependencies.db.isHealthy()) {
      return;
    }
    // Skip disconnected transports so transient disconnects or reauth pauses never
    // burn through `OUTBOX_MAX_ATTEMPTS` and permanently drop replies; `onConnectionStarted`
    // pokes the outbox as soon as the transport comes back online.
    if (!dependencies.connectionManager.listActiveConnectionIds().includes(connectionId)) {
      return;
    }
    activeOutboxConnections.add(connectionId);
    try {
      // Loop up to 20 passes so multi-segment replies deliver back-to-back in strict order
      // once segment 0 succeeds, while remaining blocked behind a 429-backed-off segment 0 (P2-3).
      for (let pass = 0; pass < 20 && !stopped; pass += 1) {
        const batch = dependencies.db.claimDueOutbox(10, Date.now(), connectionId);
        if (batch.length === 0) {
          break;
        }
        let anyProgressed = false;
        for (const item of batch) {
          const isControlReply = item.inbox_id.startsWith('ctrl_');
          const parentInbox = isControlReply ? null : dependencies.db.getInboxById(item.inbox_id);
          const externalUserId = item.external_user_id ?? parentInbox?.external_user_id ?? null;
          const principalUserId = item.principal_user_id ?? parentInbox?.principal_user_id ?? null;

          // Legacy synthetic replies have no parent inbox from which to recover the recipient.
          if (isControlReply && (!externalUserId || principalUserId === null)) {
            dependencies.db.cancelOutboxItem(item.outbox_id, 'Missing control reply identity.');
            anyProgressed = true;
            continue;
          }
          // Re-verify connection, Bot, active project, and external user authorization before every delivery (P1-2).
          const authCheck = isUserAuthorizedForDelivery(
            item.connection_id,
            externalUserId,
            principalUserId,
          );
          if (!authCheck.ok) {
            dependencies.db.cancelOutboxItem(item.outbox_id, authCheck.reason);
            anyProgressed = true;
            continue;
          }

          // Control replies (`ctrl_`) have no parent inbox row; all turn-bound outbox deliveries
          // share the same config_version, thread/channel, recipient, and active-session fence.
          const deliveryCaps = getImPlatformDriver(authCheck.connection.platform)?.capabilities;
          if (!isControlReply) {
            const inbox = parentInbox;
            const session = inbox?.session_id ? sessionsDb.getSessionById(inbox.session_id) : null;
            if (item.segment_key.startsWith('tool:') && inbox) {
              const current = dependencies.db.getConversationByKey(inbox.connection_id, inbox.canonical_thread_key);
              if (!session || current?.status !== 'active' || current.session_id !== inbox.session_id || item.run_id !== inbox.run_id) {
                dependencies.db.cancelOutboxItem(item.outbox_id, 'IM conversation changed.');
                anyProgressed = true;
                continue;
              }
            }
            const allowPreviewOverwrite = Boolean(
              deliveryCaps?.streamingPreview
              && (item.segment_key === 'final:0' || item.segment_key === 'terminal_notice'),
            );
            if (
              (item.target_message_ts && !allowPreviewOverwrite)
              || !inbox
              || inbox.config_version_at_accept !== authCheck.connection.config_version
              || inbox.reply_thread_ts !== item.thread_ts
              || inbox.bot_id !== authCheck.connection.bot_id
              || inbox.channel_id !== item.channel_id
              || inbox.external_user_id !== externalUserId
              || inbox.principal_user_id !== principalUserId
              || (inbox.session_id && (!session || session.isArchived || session.bot_id !== inbox.bot_id))
            ) {
              dependencies.db.cancelOutboxItem(item.outbox_id, 'IM authorization or session changed.');
              anyProgressed = true;
              continue;
            }
          }
          const outboxBotId = authCheck.connection.bot_id;
          const snapshot = item.segment_key.startsWith('tool:file:')
            ? dependencies.db.sdkStateGet('conn:' + item.connection_id + ':im-out', item.outbox_id) : undefined;
          if (snapshot === null) {
            handlePermanentOutboxFailure(item, '附件快照不可用。', outboxBotId);
            anyProgressed = true;
            continue;
          }
          dependencies.metrics?.recordOutboxAttempt(item.connection_id, outboxBotId);
          const result = item.target_message_ts
            ? await dependencies.connectionManager.editMessage(item.connection_id, {
                channelId: item.channel_id,
                threadTs: item.thread_ts,
                messageTs: item.target_message_ts,
                markdown: item.content_markdown,
              })
            : await dependencies.connectionManager.postMessage(item.connection_id, {
                channelId: item.channel_id,
                threadTs: item.thread_ts,
                markdown: item.content_markdown,
                sendId: item.outbox_id,
                ...(snapshot ? { attachment: JSON.parse(snapshot) } : {}),
              });

          if (result.ok) {
            dependencies.metrics?.recordOutboxSent(item.connection_id, outboxBotId);
            dependencies.db.markOutboxSent(item.outbox_id, result.messageTs);
            anyProgressed = true;
            continue;
          }

          // If editing a preview message fails because it was deleted, clear target_message_ts and fall back to posting.
          if (item.target_message_ts && /message_not_found/i.test(result.error)) {
            dependencies.metrics?.recordOutboxRetry(item.connection_id, outboxBotId);
            dependencies.db.scheduleOutboxRetry(
              item.outbox_id,
              Date.now() + 200,
              result.error,
              true,
              { decrementAttemptCount: true },
            );
            continue;
          }

          if (result.uncertain) {
            dependencies.metrics?.recordOutboxUncertain(item.connection_id, outboxBotId);
            dependencies.db.markOutboxUncertain(item.outbox_id, result.error);
            anyProgressed = true;
            continue;
          }
          if (result.permanent) {
            handlePermanentOutboxFailure(item, result.error, outboxBotId);
            anyProgressed = true;
            continue;
          }
          // Handle 429 independently before the generic attempt cap so rate limiting
          // does not prematurely drop replies; still bound total wait by a max age window.
          if (result.rateLimited) {
            dependencies.metrics?.recordOutboxRateLimited(item.connection_id, outboxBotId);
            if (Date.now() - item.created_at >= outboxRateLimitMaxWindowMs) {
              handlePermanentOutboxFailure(item, result.error, outboxBotId);
              anyProgressed = true;
              continue;
            }
            dependencies.metrics?.recordOutboxRetry(item.connection_id, outboxBotId);
            const backoffMs = Math.min(300_000, Math.max(1000, result.retryAfterMs ?? 5000));
            dependencies.db.scheduleOutboxRetry(
              item.outbox_id,
              Date.now() + backoffMs,
              result.error,
              false,
              { decrementAttemptCount: true },
            );
            continue;
          }
          if (item.attempt_count >= OUTBOX_MAX_ATTEMPTS) {
            handlePermanentOutboxFailure(item, result.error, outboxBotId);
            anyProgressed = true;
            continue;
          }

          dependencies.metrics?.recordOutboxRetry(item.connection_id, outboxBotId);
          const backoffMs = Math.min(60_000, 1000 * 2 ** Math.min(item.attempt_count, 5));
          dependencies.db.scheduleOutboxRetry(item.outbox_id, Date.now() + backoffMs, result.error);
        }
        if (!anyProgressed) {
          break;
        }
      }
    } finally {
      activeOutboxConnections.delete(connectionId);
    }
  };

  const processOutboxOnce = async (): Promise<void> => {
    if (stopped || !dependencies.db.isHealthy()) {
      return;
    }
    const activeConnectionIds = new Set(dependencies.connectionManager.listActiveConnectionIds());
    if (activeConnectionIds.size === 0) {
      return;
    }
    const connectionIds = dependencies.db
      .listConnectionIdsWithDueOutbox(Date.now())
      .filter((connId) => activeConnectionIds.has(connId));
    await Promise.all(connectionIds.map((connId) => processOutboxForConnection(connId)));
  };

  const pokeOutbox = (connectionId?: string): void => {
    if (connectionId) {
      void processOutboxForConnection(connectionId);
      return;
    }
    void processOutboxOnce();
  };

  const handleIncomingDuringActiveTurn = async (convKey: string, incomingRow: ImInboxRow): Promise<void> => {
    if (stopped || !dependencies.db.isHealthy() || incomingRow.coalesce_barrier === 1) {
      return;
    }
    const activeTurn = turnInterrupts.get(convKey);
    if (!activeTurn) {
      scheduleNextDispatchWakeup();
      if (incomingRow.dispatch_after <= Date.now()) {
        poke(incomingRow.bot_id);
      }
      return;
    }
    if (
      activeTurn.coalesceBarrier !== 0
      || activeTurn.botId !== incomingRow.bot_id
      || activeTurn.principalUserId !== incomingRow.principal_user_id
      || activeTurn.configVersion !== incomingRow.config_version_at_accept
    ) {
      scheduleNextDispatchWakeup();
      return;
    }
    if (!activeTurn.engineLaunched) {
      // `onBeforeEngineLaunch` checks `hasLaterQueuedPlainMessage` with shared batch limits
      // and bounces the unlaunched turn back to queue only if the next row can coalesce.
      if (
        dependencies.db.hasLaterQueuedPlainMessage(
          incomingRow.connection_id,
          incomingRow.canonical_thread_key,
          activeTurn.inboxId,
          activeTurn.principalUserId,
          activeTurn.configVersion,
          Date.now(),
          { forBatchCoalesce: true },
        )
      ) {
        dependencies.db.clearPendingDispatchAfter(incomingRow.connection_id, incomingRow.canonical_thread_key);
      } else {
        scheduleNextDispatchWakeup();
      }
      return;
    }
    if (activeTurn.hasEnteredExecution) {
      dependencies.db.clearPendingDispatchAfter(incomingRow.connection_id, incomingRow.canonical_thread_key);
      if (
        !activeTurn.queuedNoticeSent
        && isUserAuthorizedForDelivery(
          incomingRow.connection_id,
          incomingRow.external_user_id,
          incomingRow.principal_user_id,
        ).ok
      ) {
        activeTurn.queuedNoticeSent = true;
        dependencies.db.enqueueOutboxIdempotent({
          inboxId: incomingRow.inbox_id,
          connectionId: incomingRow.connection_id,
          segmentKey: 'queued_supplement_notice',
          channelId: incomingRow.channel_id,
          threadTs: incomingRow.reply_thread_ts,
          externalUserId: incomingRow.external_user_id,
          principalUserId: incomingRow.principal_user_id,
          contentMarkdown: '已收到补充，当前操作完成后一起处理。',
        });
        pokeOutbox();
      }
      return;
    }
    // Check queue order from the active turn so a command/user/config barrier stops auto-interrupt.
    if (
      !dependencies.db.hasLaterQueuedPlainMessage(
        incomingRow.connection_id,
        incomingRow.canonical_thread_key,
        activeTurn.inboxId,
        activeTurn.principalUserId,
        activeTurn.configVersion,
      )
    ) {
      scheduleNextDispatchWakeup();
      return;
    }
    if (activeTurn.abortInFlight) {
      dependencies.db.clearPendingDispatchAfter(incomingRow.connection_id, incomingRow.canonical_thread_key);
      return;
    }
    if (activeTurn.supersededCount >= maxAutoInterrupts) {
      dependencies.db.clearPendingDispatchAfter(incomingRow.connection_id, incomingRow.canonical_thread_key);
      return;
    }
    if (!activeTurn.runId) {
      scheduleNextDispatchWakeup();
      return;
    }
    const elapsed = Date.now() - activeTurn.startedAt;
    if (elapsed < interruptCooldownMs) {
      turnInterrupts.scheduleCooldown(convKey, interruptCooldownMs - elapsed, () => {
        if (stopped || !dependencies.db.isHealthy()) {
          return;
        }
        const latest = dependencies.db.hasLaterQueuedPlainMessage(
          incomingRow.connection_id,
          incomingRow.canonical_thread_key,
          activeTurn.inboxId,
          activeTurn.principalUserId,
          activeTurn.configVersion,
        );
        if (latest) {
          void handleIncomingDuringActiveTurn(convKey, latest);
        }
      });
      return;
    }

    turnInterrupts.beginSupersede(activeTurn);
    let aborted = false;
    try {
      const abortResult = await abortDetachedChatTurn(
        { sessionId: activeTurn.sessionId, expectedRunId: activeTurn.runId, reason: 'superseded' },
        { runtime: dependencies.runtime },
      );
      aborted = abortResult.aborted;
    } catch (error) {
      console.warn('[ImDispatcher] Phase-aware auto-interrupt failed:', error);
    }
    if (stopped || !dependencies.db.isHealthy()) {
      turnInterrupts.consumeSuperseded(activeTurn.inboxId);
      return;
    }
    turnInterrupts.finishSupersede(convKey, activeTurn, aborted);
    dependencies.db.clearPendingDispatchAfter(incomingRow.connection_id, incomingRow.canonical_thread_key);
  };

  const executeSingleInbox = async (
    botId: string,
    excludedConversations: ReadonlyArray<{ connectionId: string; canonicalThreadKey: string }>,
  ): Promise<{
    outcome: 'progressed' | 'skipped_busy' | 'idle';
    skippedConversation?: { connectionId: string; canonicalThreadKey: string };
  }> => {
    if (stopped || !dependencies.db.isHealthy()) {
      return { outcome: 'idle' };
    }

    // Preempt idle background consolidation before non-blocking tryAcquire so
    // IM never occupies `runExclusive` wait queues that would block Web sends.
    // Pass `null` before session selection so other sessions' pending idle timers
    // (such as a previous session replaced via `/new`) are preserved.
    dependencies.botsRuntime.autoConsolidator.preempt(botId, null);
    const lease = dependencies.botsRuntime.runRegistry.tryAcquire(botId, {
      sessionId: '',
      source: 'im',
    });
    if (!lease) {
      return { outcome: 'idle' };
    }

    let claimed: ImInboxRow | null = null;
    let transitionReaction: (nextEmoji: string | null) => void = () => {};
    let previewMessageTs: string | null = null;
    let observedRunId: string | null = null;
    let launchedAt: number | null = null;
    try {
      claimed = dependencies.db.claimNextQueuedInboxBatchForBot(botId, {
        excludeConversations: excludedConversations,
        onMerged: (mergedCount, lead) => {
          dependencies.metrics?.recordInboxMerged(lead.connection_id, lead.bot_id, mergedCount);
        },
      });
      if (!claimed) {
        return { outcome: 'idle' };
      }
      const convKey = makeConversationKey(claimed.connection_id, claimed.canonical_thread_key);

      // Serialized best-effort reaction state machine on the user's original message:
      // eyes (queued) -> thinking_face (running) -> closed_lock_with_key (approval) -> ok_hand / x / cleared.
      const claimedConnection = dependencies.db.getConnectionById(claimed.connection_id);
      const supportsReactions = Boolean(claimedConnection && getImPlatformDriver(claimedConnection.platform)?.capabilities.reactions);
      if (supportsReactions) {
        const mergedChildTs = collectImInboxSourceKeys(claimed, '[ImDispatcher]')
          .filter((key) => key !== claimed!.source_message_ts);
        for (const childTs of mergedChildTs) {
          void dependencies.connectionManager
            .removeReaction(claimed.connection_id, {
              channelId: claimed.channel_id,
              threadTs: claimed.reply_thread_ts,
              messageTs: childTs,
              emoji: 'eyes',
            })
            .catch(() => console.warn('[IM] Could not clear merged message reaction.'));
        }
      }
      let currentReaction: string | null = supportsReactions && claimed.source_message_ts ? 'eyes' : null;
      let reactionChain: Promise<void> = Promise.resolve();
      transitionReaction = (nextEmoji: string | null): void => {
        const sourceTs = claimed?.source_message_ts;
        if (!supportsReactions || !sourceTs || nextEmoji === currentReaction) {
          return;
        }
        const prevEmoji = currentReaction;
        currentReaction = nextEmoji;
        const connId = claimed!.connection_id;
        const channelId = claimed!.channel_id;
        const threadTs = claimed!.reply_thread_ts;
        const extUserId = claimed!.external_user_id;
        const principalUserId = claimed!.principal_user_id;
        reactionChain = reactionChain
          .then(async () => {
            if (nextEmoji && !isUserAuthorizedForDelivery(connId, extUserId, principalUserId).ok) {
              return;
            }
            if (prevEmoji) {
              await dependencies.connectionManager
                .removeReaction(connId, { channelId, threadTs, messageTs: sourceTs, emoji: prevEmoji })
                .catch(() => console.warn('[IM] Could not update message reaction.'));
            }
            if (nextEmoji) {
              await dependencies.connectionManager
                .addReaction(connId, { channelId, threadTs, messageTs: sourceTs, emoji: nextEmoji })
                .catch(() => console.warn('[IM] Could not update message reaction.'));
            }
          })
          .catch(() => console.warn('[IM] Could not update message reaction.'));
      };

      const cancelWithNotice = (row: ImInboxRow, errorCode: string, errorMessage: string, contentMarkdown: string) => {
        const canNotify = isUserAuthorizedForDelivery(
          row.connection_id,
          row.external_user_id,
          row.principal_user_id,
        ).ok;
        const committed = dependencies.db.completeInboxWithOutbox({
          inboxId: row.inbox_id,
          status: 'cancelled',
          errorCode,
          errorMessage,
          outboxItems: canNotify
            ? [{
                connectionId: row.connection_id,
                segmentKey: 'terminal_notice',
                channelId: row.channel_id,
                threadTs: row.reply_thread_ts,
                externalUserId: row.external_user_id,
                principalUserId: row.principal_user_id,
                contentMarkdown,
              }]
            : [],
        });
        if (committed) {
          transitionReaction(null);
          if (canNotify) {
            pokeOutbox(row.connection_id);
          }
        }
      };

      if (claimed.expires_at <= Date.now()) {
        cancelWithNotice(claimed, 'INBOX_EXPIRED', 'Queued message expired before execution.',
          '这条消息在排队期间已超时未执行，请重新发送。');
        return { outcome: 'progressed' };
      }

      const precheck = verifyExecutionPreconditions(claimed);
      if (!precheck.ok) {
        if (dependencies.db.markInboxTerminal(claimed.inbox_id, 'cancelled', precheck.code, precheck.reason)) {
          transitionReaction(null);
        }
        return { outcome: 'progressed' };
      }
      const { connection, bot: verifiedBot } = precheck;
      const platformDriver = getImPlatformDriver(connection.platform);
      const platformCaps = platformDriver?.capabilities;
      const mapped = dependencies.db.getConversationByKey(connection.connection_id, claimed.canonical_thread_key);
      const session = mapped?.status === 'active' ? sessionsDb.getSessionById(mapped.session_id) : null;
      if (isRetiredProvider(connection.model_mode === 'custom' ? connection.custom_provider : verifiedBot.defaultProvider)
        || (session?.bot_id === verifiedBot.botId && isRetiredProvider(session.provider))) {
        cancelWithNotice(claimed, 'PROVIDER_RETIRED', PROVIDER_RETIRED_MESSAGE, 'Cursor Agent 已退役，这条排队消息未执行。');
        return { outcome: 'progressed' };
      }
      const targetModel = resolveImConnectionModelTarget(verifiedBot, connection);

      // Bound this turn to the permissions observed before asynchronous preparation.
      const initialMode = resolveImPermissionCeiling(verifiedBot.permissionMode, connection.remote_permission_mode, targetModel.provider);

      // The provider may have changed since acceptance. Check the canonical command
      // before rotating the session, without expanding unrelated Markdown commands.
      if (claimed.allow_slash_passthrough === 1) {
        const command = claimed.prompt_text?.split(/\s/, 1)[0];
        const available = command === '/compact'
          ? dependencies.commandRouter.getCapabilities(targetModel.provider).supportsCompaction
          : (await dependencies.commandRouter.listSkills(targetModel.provider, verifiedBot.projectPath))
              .some((skill) => '/' + skill.command.replace(/^\//, '') === command);
        if (!available) {
          cancelWithNotice(claimed, 'COMMAND_UNAVAILABLE', 'Queued command unavailable on the current provider.',
            `当前引擎（${targetModel.provider}）不支持这条排队命令，未执行。请发送 \`/skills\` 查看可用命令。`);
          return { outcome: 'progressed' };
        }
      }

      let sessionId: string;
      try {
        sessionId = resolveOrCreateConversationSession(claimed, connection, targetModel);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        const canNotify = isUserAuthorizedForDelivery(
          claimed.connection_id,
          claimed.external_user_id,
          claimed.principal_user_id,
        ).ok;
        const committed = dependencies.db.completeInboxWithOutbox({
          inboxId: claimed.inbox_id,
          status: 'failed',
          errorCode: getErrorCode(error) === 'PROVIDER_RETIRED' ? 'PROVIDER_RETIRED' : 'SESSION_INIT_FAILED',
          errorMessage: msg,
          outboxItems: canNotify
            ? [{
                connectionId: claimed.connection_id,
                segmentKey: 'terminal_notice',
                channelId: claimed.channel_id,
                threadTs: claimed.reply_thread_ts,
                externalUserId: claimed.external_user_id,
                principalUserId: claimed.principal_user_id,
                contentMarkdown: `无法为该对话初始化 Bot 会话：${msg}`,
              }]
            : [],
        });
        if (committed) {
          transitionReaction('x');
          if (canNotify) {
            pokeOutbox(claimed.connection_id);
          }
        }
        return { outcome: 'progressed' };
      }

      // Guard against hitting PROVIDER_INPUT_DEFERRED when the session still has
      // background work or a resident engine turn in flight.
      const hasEngineWork = dependencies.runtime.hasBackgroundWork(sessionId)
        || (dependencies.runtime.hasSessionWork?.(sessionId) ?? false);
      if (hasEngineWork) {
        const requeued = dependencies.db.requeueInbox(claimed.inbox_id, { restoreAttemptCount: true });
        if (requeued) {
          return {
            outcome: 'skipped_busy',
            skippedConversation: {
              connectionId: claimed.connection_id,
              canonicalThreadKey: claimed.canonical_thread_key,
            },
          };
        }
        return { outcome: 'progressed' };
      }

      lease.updateSessionId(sessionId);
      dependencies.db.setInboxSessionId(claimed.inbox_id, sessionId);

      const activeTurn: ActiveImTurn = {
        inboxId: claimed.inbox_id,
        botId: claimed.bot_id,
        sessionId,
        runId: null,
        principalUserId: claimed.principal_user_id,
        configVersion: claimed.config_version_at_accept,
        coalesceBarrier: claimed.coalesce_barrier,
        engineLaunched: false,
        hasEnteredExecution: false,
        startedAt: Date.now(),
        supersededCount: turnInterrupts.getPendingSupersededCount(convKey),
        abortInFlight: false,
        queuedNoticeSent: false,
      };
      turnInterrupts.register(convKey, activeTurn);

      const textAccumulator = createImTurnTextAccumulator();
      let sawApprovalTimeout = false;

      // V1b best-effort streaming preview state (throttled every `previewThrottleMs`,
      // overwritten in-place by final:0 via `targetMessageTs`).
      let lastPreviewText = '';
      let lastPreviewSentAt = Date.now();
      let previewTimer: ReturnType<typeof setTimeout> | null = null;
      let previewInFlight: Promise<void> | null = null;
      let turnSettled = false;
      let barrierProgressCount = 0;
      let lastBarrierProgressAt = 0;

      const flushBarrierProgress = (): void => {
        if (!platformCaps?.progressOnBarrier || turnSettled || stopped) {
          return;
        }
        if (barrierProgressCount >= BARRIER_PROGRESS_MAX_MESSAGES) {
          return;
        }
        const now = Date.now();
        if (lastBarrierProgressAt > 0 && now - lastBarrierProgressAt < BARRIER_PROGRESS_MIN_INTERVAL_MS) {
          return;
        }
        if (
          !isUserAuthorizedForDelivery(
            connection.connection_id,
            claimed!.external_user_id,
            claimed!.principal_user_id,
          ).ok
        ) {
          return;
        }
        const chunk = textAccumulator.drainCommitted({ minChars: BARRIER_PROGRESS_MIN_CHARS });
        if (!chunk) {
          return;
        }
        const segmentKey = `progress:${barrierProgressCount}`;
        barrierProgressCount += 1;
        lastBarrierProgressAt = now;
        activeTurn.hasEnteredExecution = true;
        dependencies.db.enqueueOutboxIdempotent({
          inboxId: claimed!.inbox_id,
          connectionId: connection.connection_id,
          runId: observedRunId,
          segmentKey,
          channelId: claimed!.channel_id,
          threadTs: claimed!.reply_thread_ts,
          externalUserId: claimed!.external_user_id,
          principalUserId: claimed!.principal_user_id,
          contentMarkdown: chunk,
        });
        pokeOutbox();
      };

      const formatPreviewMarkdown = (raw: string): string => {
        const cap = Math.max(200, IM_DEFAULT_SAFE_CHUNK_CHARS - 40);
        const body = raw.length > cap ? `${raw.slice(0, cap)}…` : raw;
        return `${body}\n\n_✍️ 正在输入…_`;
      };

      const flushPreviewNow = (): void => {
        if (!platformCaps?.streamingPreview || turnSettled || stopped || previewThrottleMs <= 0) {
          return;
        }
        // Re-verify user authorization before every live streaming preview send/edit (P1-2).
        if (
          !isUserAuthorizedForDelivery(
            connection.connection_id,
            claimed!.external_user_id,
            claimed!.principal_user_id,
          ).ok
        ) {
          return;
        }
        const aggregated = textAccumulator.getAggregatedText();
        if (!aggregated || aggregated === lastPreviewText) {
          return;
        }
        if (previewInFlight) {
          return;
        }
        const snapshot = aggregated;
        const previewMarkdown = formatPreviewMarkdown(snapshot);
        lastPreviewText = snapshot;
        lastPreviewSentAt = Date.now();

        previewInFlight = (async () => {
          try {
            if (!previewMessageTs) {
              const res = await dependencies.connectionManager.postMessage(connection.connection_id, {
                channelId: claimed!.channel_id,
                threadTs: claimed!.reply_thread_ts,
                markdown: previewMarkdown,
              });
              if (res.ok) {
                previewMessageTs = res.messageTs;
              }
            } else {
              const res = await dependencies.connectionManager.editMessage(connection.connection_id, {
                channelId: claimed!.channel_id,
                threadTs: claimed!.reply_thread_ts,
                messageTs: previewMessageTs,
                markdown: previewMarkdown,
              });
              if (!res.ok && /message_not_found/i.test(res.error)) {
                previewMessageTs = null;
              }
            }
          } catch {
            console.warn('[IM] Streaming preview unavailable, continuing the turn.');
          } finally {
            previewInFlight = null;
            if (!turnSettled && !stopped && textAccumulator.getAggregatedText() !== lastPreviewText) {
              schedulePreviewFlush();
            }
          }
        })();
      };

      const schedulePreviewFlush = (): void => {
        if (!platformCaps?.streamingPreview || turnSettled || stopped || previewThrottleMs <= 0) {
          return;
        }
        const elapsed = Date.now() - lastPreviewSentAt;
        if (elapsed >= previewThrottleMs && !previewInFlight) {
          flushPreviewNow();
          return;
        }
        if (!previewTimer) {
          const delay = Math.max(10, previewThrottleMs - elapsed);
          previewTimer = setTimeout(() => {
            previewTimer = null;
            flushPreviewNow();
          }, delay);
          previewTimer.unref?.();
        }
      };

      const onOutboundEvent = (outbound: NormalizedMessage): void => {
        if (
          outbound.kind === 'stream_delta'
          && !outbound.parentToolUseId
          && !outbound.isCompactSummary
          && typeof outbound.content === 'string'
          && outbound.content.length > 0
        ) {
          if (currentReaction === 'closed_lock_with_key') {
            transitionReaction('thinking_face');
          }
          if (textAccumulator.appendStreamDelta(outbound.content)) {
            schedulePreviewFlush();
          }
          return;
        }

        if (outbound.kind === 'stream_end' && !outbound.parentToolUseId) {
          textAccumulator.endStreamSegment();
          return;
        }

        if (
          outbound.kind === 'text'
          && outbound.role === 'assistant'
          && !outbound.parentToolUseId
          && !outbound.compact
          && !outbound.isCompactSummary
          && hasVisibleText(outbound.content ?? '')
        ) {
          if (currentReaction === 'closed_lock_with_key') {
            transitionReaction('thinking_face');
          }
          const rowKey = outbound.id || `seq_${outbound.seq ?? textAccumulator.getSegmentCount()}`;
          if (textAccumulator.upsertFinalText(rowKey, outbound.content ?? '')) {
            schedulePreviewFlush();
          }
          return;
        }

        if (outbound.kind === 'permission_request' && outbound.requestId) {
          activeTurn.hasEnteredExecution = true;
          textAccumulator.markNonTextBarrier();
          flushBarrierProgress();
          if (
            !isUserAuthorizedForDelivery(
              connection.connection_id,
              claimed!.external_user_id,
              claimed!.principal_user_id,
            ).ok
          ) {
            return;
          }
          transitionReaction('closed_lock_with_key');
          const timeoutMinutes = Math.max(1, Math.round(connection.approval_timeout_ms / 60_000));
          const toolLabel = outbound.toolName ? `\`${outbound.toolName}\`` : '工具调用';
          const inputSummary = formatApprovalInputSummary(outbound.input);
          const detailSuffix = inputSummary ? `（\`${inputSummary}\`）` : '';
          const sessionUrl = buildPublicSessionUrl(sessionId);
          const linkHint = sessionUrl
            ? `请前往 CloudCLI 审批：${sessionUrl}`
            : '请打开 CloudCLI 页面进行审批。';
          dependencies.db.enqueueOutboxIdempotent({
            inboxId: claimed!.inbox_id,
            connectionId: connection.connection_id,
            runId: observedRunId,
            segmentKey: `approval:${outbound.requestId}`,
            channelId: claimed!.channel_id,
            threadTs: claimed!.reply_thread_ts,
            externalUserId: claimed!.external_user_id,
            principalUserId: claimed!.principal_user_id,
            contentMarkdown: `需要权限审批：${toolLabel}${detailSuffix}（超过 ${timeoutMinutes} 分钟未响应将自动拒绝）。${linkHint}`,
          });
          pokeOutbox();
          return;
        }

        if (outbound.kind === 'tool_use' && !outbound.parentToolUseId) {
          activeTurn.hasEnteredExecution = true;
          textAccumulator.markNonTextBarrier();
          flushBarrierProgress();
        }

        if (
          outbound.kind === 'tool_use'
          && outbound.toolName === 'bot_profile_propose'
          && outbound.toolId
        ) {
          if (
            !isUserAuthorizedForDelivery(
              connection.connection_id,
              claimed!.external_user_id,
              claimed!.principal_user_id,
            ).ok
          ) {
            return;
          }
          const sessionUrl = buildPublicSessionUrl(sessionId);
          const linkHint = sessionUrl ? `（${sessionUrl}）` : '';
          dependencies.db.enqueueOutboxIdempotent({
            inboxId: claimed!.inbox_id,
            connectionId: connection.connection_id,
            runId: observedRunId,
            segmentKey: `proposal_notice:${outbound.toolId}`,
            channelId: claimed!.channel_id,
            threadTs: claimed!.reply_thread_ts,
            externalUserId: claimed!.external_user_id,
            principalUserId: claimed!.principal_user_id,
            contentMarkdown: `Bot 生成了一份人设提案卡片，请前往 CloudCLI 页面查看并一键确认${linkHint}。`,
          });
          pokeOutbox();
          return;
        }

        if (outbound.kind === 'error' && /timed out waiting for approval/i.test(outbound.text ?? '')) {
          sawApprovalTimeout = true;
        }
      };

      const TYPING_KEEPALIVE_MS = 5_000;
      let typingTimer: ReturnType<typeof setInterval> | null = null;
      let typingStarted = false;
      let typingInFlight = false;
      const sendTypingPulse = () => {
        if (turnSettled || stopped || typingInFlight || !platformCaps?.typingIndicator) return;
        typingInFlight = true;
        void dependencies.connectionManager
          .startTyping(connection.connection_id, claimed!.channel_id)
          .catch(() => console.warn('[IM] Could not start typing indicator.'))
          .finally(() => { typingInFlight = false; });
      };
      const beginTyping = () => {
        if (!platformCaps?.typingIndicator || typingStarted) return;
        typingStarted = true;
        sendTypingPulse();
        typingTimer = setInterval(sendTypingPulse, TYPING_KEEPALIVE_MS);
        typingTimer.unref();
      };
      const endTyping = () => {
        if (typingTimer) {
          clearInterval(typingTimer);
          typingTimer = null;
        }
        if (typingStarted) {
          typingStarted = false;
          void dependencies.connectionManager
            .stopTyping(connection.connection_id, claimed!.channel_id)
            .catch(() => console.warn('[IM] Could not stop typing indicator.'));
        }
      };

      const mergedAttachments = platformDriver?.loadInboundAttachments(
        dependencies.db,
        connection.connection_id,
        collectImInboxSourceKeys(claimed, '[ImDispatcher]'),
        INBOUND_MAX_ATTACHMENTS,
      ) ?? [];
      const inbox = claimed;
      let toolFiles = 0;
      let toolBytes = 0;
      let toolMessages = 0;
      const tools = imMcp.bind(sessionId,dependencies.mcpPort?.() ?? 3001,{
        platform:connection.platform,
        root:sessionsDb.getSessionById(sessionId)?.worktree_path ?? verifiedBot.projectPath,
        hasSessionArtifactDirs:sessionsService.supportsSessionArtifactDirs(targetModel.provider),
        sessionArtifactDirs() {
          // On a first turn the engine can assign the provider session ID after MCP registration.
          const run = chatRunRegistry.getRun(sessionId);
          const provider = run?.provider ?? targetModel.provider;
          const nativeSessionId = run?.providerSessionId || sessionsDb.getSessionById(sessionId)?.provider_session_id;
          if (!nativeSessionId) return [];
          return sessionsService.listSessionArtifactDirs(provider,nativeSessionId);
        },
        transport:dependencies.connectionManager.getActiveTransport(connection.connection_id),
        authorized() {
          if (stopped || turnSettled || !observedRunId || !dependencies.db.isHealthy()) return false;
          const run = chatRunRegistry.getRun(sessionId);
          if (run?.status !== 'running' || run.runId !== observedRunId) return false;
          const row = dependencies.db.getInboxById(inbox.inbox_id);
          const conversation = dependencies.db.getConversationByKey(inbox.connection_id,inbox.canonical_thread_key);
          const session = sessionsDb.getSessionById(sessionId);
          return row?.status === 'running' && row.engine_launched === 1 && row.run_id === observedRunId
            && row.session_id === sessionId && conversation?.status === 'active' && conversation.session_id === sessionId
            && session?.bot_id === inbox.bot_id && !session.isArchived && verifyExecutionPreconditions(row).ok;
        },
        enqueue(markdown,attachment) {
          const size = attachment ? Buffer.byteLength(attachment.data,'base64') : 0;
          if (attachment && (toolFiles >= 8 || toolBytes + size > 32 * 1024 * 1024)) throw new Error('Attachment budget exceeded');
          if (!observedRunId) throw new Error('No active IM run');
          dependencies.db.enqueueToolDelivery(inbox, observedRunId, markdown, attachment && JSON.stringify(attachment));
          activeTurn.hasEnteredExecution = true;
          toolMessages++;
          if (attachment) { toolFiles++; toolBytes += size; }
          pokeOutbox();
        },
      });
      let turnResult;
      try {
        turnResult = await runDetachedChatTurn(
          {
            sessionId,
            userId: claimed.principal_user_id,
            content: claimed.prompt_text ?? '',
            sessionMcpServers: [tools.descriptor],
            options: {
              permissionMode: initialMode,
              ...(targetModel.model ? { model: targetModel.model } : {}),
              ...(targetModel.effort ? { effort: targetModel.effort } : {}),
              ...(mergedAttachments.length > 0 ? { attachments: mergedAttachments } : {}),
            },
            interruptActiveRun: false,
            botRunSource: 'im',
            botRunToken: lease.runToken,
            permissionCeiling: connection.remote_permission_mode,
            allowSlashPassthrough: claimed.allow_slash_passthrough === 1,
            unattendedApprovalTimeoutMs: connection.approval_timeout_ms,
            onRunCreated: ({ runId }) => {
              const bound = dependencies.db.setInboxRunId(claimed!.inbox_id, runId);
              if (!bound) {
                return;
              }
              observedRunId = runId;
              activeTurn.runId = runId;
              if (claimed!.coalesce_barrier === 0) {
                const newer = dependencies.db.hasLaterQueuedPlainMessage(
                  claimed!.connection_id,
                  claimed!.canonical_thread_key,
                  claimed!.inbox_id,
                  claimed!.principal_user_id,
                  claimed!.config_version_at_accept,
                );
                if (newer) {
                  void handleIncomingDuringActiveTurn(convKey, newer);
                }
              }
            },
            onBeforeEngineLaunch: () => {
              const recheck = verifyExecutionPreconditions(claimed!);
              if (!recheck.ok) {
                return { allowed: false, reason: recheck.reason };
              }
              const latestMode = resolveImPermissionCeiling(
                recheck.bot.permissionMode, recheck.connection.remote_permission_mode, targetModel.provider,
              );
              if (latestMode !== initialMode) {
                return { allowed: false, reason: 'Bot permissions changed before launch. Please resend.' };
              }
              if (
                claimed!.coalesce_barrier === 0
                && activeTurn.supersededCount < maxAutoInterrupts
                && dependencies.db.hasLaterQueuedPlainMessage(
                  claimed!.connection_id,
                  claimed!.canonical_thread_key,
                  claimed!.inbox_id,
                  claimed!.principal_user_id,
                  claimed!.config_version_at_accept,
                  Date.now(),
                  { forBatchCoalesce: true },
                )
              ) {
                return { allowed: false, reason: COALESCE_BOUNCE_REASON };
              }
              const marked = dependencies.db.markInboxEngineLaunched(claimed!.inbox_id);
              if (!marked) {
                return { allowed: false, reason: 'Inbox item is no longer active.' };
              }
              activeTurn.engineLaunched = true;
              activeTurn.startedAt = Date.now();
              launchedAt = activeTurn.startedAt;
              const queueWaitMs = Math.max(0, activeTurn.startedAt - claimed!.created_at);
              dependencies.metrics?.recordTurnStarted(claimed!.connection_id, claimed!.bot_id, queueWaitMs);
              transitionReaction('thinking_face');
              beginTyping();
              return { allowed: true };
            },
            onOutboundEvent,
          },
          { runtime: dependencies.runtime },
        );
      } finally {
        tools.close();
        turnSettled = true;
        endTyping();
        turnInterrupts.unregister(convKey, claimed.inbox_id);
      }
      if (previewTimer) {
        clearTimeout(previewTimer);
        previewTimer = null;
      }
      const pendingPreview = previewInFlight as Promise<void> | null;
      if (pendingPreview) {
        await pendingPreview.catch(() => console.warn('[IM] Pending preview failed.'));
      }

      if (!turnResult.started && turnResult.busy) {
        const refreshed = dependencies.db.getInboxById(claimed.inbox_id);
        if (refreshed && refreshed.engine_launched === 0) {
          const requeued = dependencies.db.requeueInbox(claimed.inbox_id, { restoreAttemptCount: true });
          if (requeued) {
            return {
              outcome: 'skipped_busy',
              skippedConversation: {
                connectionId: claimed.connection_id,
                canonicalThreadKey: claimed.canonical_thread_key,
              },
            };
          }
        }
        return { outcome: 'progressed' };
      }

      if (!turnResult.started && turnResult.error === COALESCE_BOUNCE_REASON) {
        const refreshed = dependencies.db.getInboxById(claimed.inbox_id);
        if (refreshed && refreshed.engine_launched === 0) {
          const requeued = dependencies.db.requeueInbox(claimed.inbox_id);
          if (requeued) {
            dependencies.metrics?.recordCoalesceBounced(claimed.connection_id, claimed.bot_id);
            dependencies.db.clearPendingDispatchAfter(claimed.connection_id, claimed.canonical_thread_key);
          }
        }
        return { outcome: 'progressed' };
      }

      if (!turnResult.started) {
        turnInterrupts.clearTurnOutcome(convKey, claimed.inbox_id);
        if (dependencies.db.markInboxTerminal(
          claimed.inbox_id,
          'cancelled',
          'LAUNCH_REVOKED',
          turnResult.error ?? 'Run did not start.',
        )) {
          transitionReaction(null);
        }
        return { outcome: 'progressed' };
      }

      let aggregatedMarkdown = textAccumulator.getAggregatedText();
      const wasAborted = turnResult.terminalStatus === 'interrupted';
      const wasSuperseded = wasAborted
        && turnResult.endReason === 'superseded'
        && turnInterrupts.consumeSuperseded(claimed.inbox_id);
      const failed = Boolean(turnResult.error) || turnResult.terminalStatus === 'failed';

      if (wasSuperseded) {
        if (previewMessageTs && platformCaps?.streamingPreview) {
          await dependencies.connectionManager
            .editMessage(connection.connection_id, {
              channelId: claimed.channel_id,
              threadTs: claimed.reply_thread_ts,
              messageTs: previewMessageTs,
              markdown: '_（收到新补充，正在重新思考…）_',
            })
            .catch(() => console.warn('[IM] Could not update superseded streaming preview.'));
        }
        if (!turnResult.userInputPersisted) {
          const canCoalesceWithNext = Boolean(
            dependencies.db.hasLaterQueuedPlainMessage(
              claimed.connection_id,
              claimed.canonical_thread_key,
              claimed.inbox_id,
              claimed.principal_user_id,
              claimed.config_version_at_accept,
              Date.now(),
              { forBatchCoalesce: true },
            ),
          );
          if (
            dependencies.db.requeueSupersededInbox(claimed.inbox_id, {
              sealBarrier: !canCoalesceWithNext,
            })
          ) {
            dependencies.metrics?.recordSupersededRequeued(claimed.connection_id, claimed.bot_id);
            transitionReaction('eyes');
            dependencies.db.clearPendingDispatchAfter(claimed.connection_id, claimed.canonical_thread_key);
            return { outcome: 'progressed' };
          }
        }
        if (dependencies.db.markInboxTerminal(
          claimed.inbox_id,
          'superseded',
          'SUPERSEDED_BY_NEW_MESSAGE',
          'Superseded by a newer plain message in the same conversation.',
        )) {
          dependencies.metrics?.recordSupersededTerminal(claimed.connection_id, claimed.bot_id);
          transitionReaction(null);
          dependencies.db.clearPendingDispatchAfter(claimed.connection_id, claimed.canonical_thread_key);
        }
        return { outcome: 'progressed' };
      }

      turnInterrupts.clearTurnOutcome(convKey, claimed.inbox_id);

      // Re-verify user authorization before persisting final reply segments (P1-2).
      const finalAuth = isUserAuthorizedForDelivery(
        connection.connection_id,
        claimed.external_user_id,
        claimed.principal_user_id,
      );
      if (!finalAuth.ok) {
        if (dependencies.db.completeInboxWithOutbox({
          inboxId: claimed.inbox_id,
          status: 'cancelled',
          errorCode: 'USER_UNBOUND',
          errorMessage: finalAuth.reason,
          outboxItems: [],
        })) {
          transitionReaction(null);
        }
        return { outcome: 'progressed' };
      }

      // Atomically commit terminal inbox status + all final outbox segments in one transaction (P2-1).
      const transportOwnsChunking = platformCaps?.finalReplyChunking === 'transport';
      const outboxItems = aggregatedMarkdown
        ? (transportOwnsChunking ? [aggregatedMarkdown] : splitReadableMessage(aggregatedMarkdown, IM_DEFAULT_SEGMENT_LIMITS)).map((chunk, index) => ({
            connectionId: connection.connection_id,
            runId: observedRunId,
            segmentKey: `final:${index}`,
            channelId: claimed!.channel_id,
            threadTs: claimed!.reply_thread_ts,
            targetMessageTs: index === 0 ? previewMessageTs : null,
            externalUserId: claimed!.external_user_id,
            principalUserId: claimed!.principal_user_id,
            contentMarkdown: chunk,
          }))
        : ((toolMessages > 0 || (platformCaps?.progressOnBarrier && barrierProgressCount > 0)) && !wasAborted && !sawApprovalTimeout && !failed)
          ? []
          : [{
            connectionId: connection.connection_id,
            runId: observedRunId,
            segmentKey: 'terminal_notice',
            channelId: claimed.channel_id,
            threadTs: claimed.reply_thread_ts,
            targetMessageTs: previewMessageTs,
            externalUserId: claimed.external_user_id,
            principalUserId: claimed.principal_user_id,
            contentMarkdown: wasAborted
              ? '当前回合已中止。'
              : sawApprovalTimeout
                ? '权限审批超时未响应，本次操作已自动拒绝并结束回合。'
                : failed
                  ? `执行失败：${turnResult.error ?? '请前往 CloudCLI 查看详情。'}`
                  : '已完成本轮处理（无额外正文输出，可在 CloudCLI 查看工具执行记录）。',
          }];

      const committed = dependencies.db.completeInboxWithOutbox({
        inboxId: claimed.inbox_id,
        status: failed ? 'failed' : 'completed',
        errorCode: failed ? 'ENGINE_FAILED' : null,
        errorMessage: failed ? (turnResult.error ?? 'Engine reported failure.') : null,
        outboxItems,
      });

      if (committed) {
        const turnDurationMs = Math.max(0, Date.now() - activeTurn.startedAt);
        if (failed) {
          dependencies.metrics?.recordTurnFailed(claimed.connection_id, claimed.bot_id, turnDurationMs);
        } else if (!wasAborted) {
          dependencies.metrics?.recordTurnCompleted(claimed.connection_id, claimed.bot_id, turnDurationMs);
        }
        if (wasAborted) {
          transitionReaction(null);
        } else if (failed) {
          transitionReaction('x');
        } else {
          transitionReaction('ok_hand');
        }
        pokeOutbox(connection.connection_id);
      }
      return { outcome: 'progressed' };
    } catch (error) {
      if (claimed && !stopped && dependencies.db.isHealthy()) {
        const refreshed = dependencies.db.getInboxById(claimed.inbox_id);
        const activeStates = new Set(['awaiting_instruction', 'queued', 'dispatching', 'running']);
        if (refreshed && activeStates.has(refreshed.status)) {
          const msg = error instanceof Error ? error.message : String(error);
          const isPreLaunch = refreshed.engine_launched === 0;
          const canNotify = isUserAuthorizedForDelivery(
            claimed.connection_id,
            claimed.external_user_id,
            claimed.principal_user_id,
          ).ok;
          const noticeMarkdown = isPreLaunch
            ? '派发消息时发生异常，本轮未执行，请重试。'
            : '运行中途发生异常，为避免重复执行有副作用的操作已停止自动重跑，请前往 CloudCLI 核对执行结果。';
          const committed = dependencies.db.completeInboxWithOutbox({
            inboxId: claimed.inbox_id,
            status: isPreLaunch ? 'failed' : 'needs_reconciliation',
            errorCode: isPreLaunch ? 'DISPATCH_ERROR' : 'MID_RUN_ERROR',
            errorMessage: msg,
            outboxItems: canNotify
              ? [{
                  connectionId: claimed.connection_id,
                  runId: observedRunId,
                  segmentKey: 'terminal_notice',
                  channelId: claimed.channel_id,
                  threadTs: claimed.reply_thread_ts,
                  targetMessageTs: previewMessageTs,
                  externalUserId: claimed.external_user_id,
                  principalUserId: claimed.principal_user_id,
                  contentMarkdown: noticeMarkdown,
                }]
              : [],
          });
          if (committed) {
            if (!isPreLaunch) {
              const turnDurationMs = Math.max(0, Date.now() - (launchedAt ?? claimed.created_at));
              dependencies.metrics?.recordTurnFailed(claimed.connection_id, claimed.bot_id, turnDurationMs);
            }
            transitionReaction(canNotify ? 'x' : null);
            if (canNotify) {
              pokeOutbox(claimed.connection_id);
            }
          }
        }
      }
      console.error('[ImDispatcher] Unexpected error dispatching IM inbox:', error);
      return { outcome: 'idle' };
    } finally {
      lease.release();
    }
  };

  const drainBot = async (botId: string): Promise<void> => {
    if (stopped || activeBotDispatchers.has(botId) || dependencies.mcpPort?.() === 0) {
      return;
    }
    activeBotDispatchers.add(botId);
    const skipped: Array<{ connectionId: string; canonicalThreadKey: string }> = [];
    const skippedKeys = new Set<string>();
    try {
      while (!stopped) {
        const result = await executeSingleInbox(botId, skipped);
        if (result.outcome === 'idle') {
          break;
        }
        if (result.outcome === 'skipped_busy' && result.skippedConversation) {
          dependencies.metrics?.recordFairnessSkipped(result.skippedConversation.connectionId, botId);
          const key = makeConversationKey(
            result.skippedConversation.connectionId,
            result.skippedConversation.canonicalThreadKey,
          );
          if (!skippedKeys.has(key) && skipped.length < 32) {
            skippedKeys.add(key);
            skipped.push(result.skippedConversation);
            continue;
          }
          break;
        }
      }
    } finally {
      activeBotDispatchers.delete(botId);
      if (!stopped && skipped.length > 0 && !busyResweepTimers.has(botId)) {
        const timer = setTimeout(() => {
          busyResweepTimers.delete(botId);
          poke(botId);
        }, BUSY_RESWEEP_DELAY_MS);
        timer.unref?.();
        busyResweepTimers.set(botId, timer);
      }
    }
  };

  const poke = (botId: string): void => {
    if (stopped) {
      return;
    }
    void drainBot(botId);
  };

  const onPlainMessageAccepted = (row: ImInboxRow): void => {
    if (stopped) {
      return;
    }
    const convKey = makeConversationKey(row.connection_id, row.canonical_thread_key);
    if (turnInterrupts.has(convKey)) {
      void handleIncomingDuringActiveTurn(convKey, row);
      return;
    }
    if (row.dispatch_after > Date.now()) {
      scheduleNextDispatchWakeup();
      return;
    }
    poke(row.bot_id);
  };

  const onAwaitingInstructionAccepted = (row: ImInboxRow): void => {
    if (stopped) {
      return;
    }
    if (row.dispatch_after > 0 && row.dispatch_after <= Date.now()) {
      sweepAwaitingInstructionReminders();
    }
    scheduleNextDispatchWakeup();
  };

  const onConnectionStarted = (connectionId: string): void => {
    if (stopped) {
      return;
    }
    sweepAwaitingInstructionReminders();
    scheduleNextDispatchWakeup();
    pokeOutbox(connectionId);
  };

  return {
    poke,
    pokeOutbox,
    onPlainMessageAccepted,
    onAwaitingInstructionAccepted,
    onConnectionStarted,
    mcpRouter:imMcp.router,
    drainBot,
    processOutboxOnce,

    start(): void {
      stopped = false;
      if (!unsubscribeBotReleased) {
        unsubscribeBotReleased = dependencies.botsRuntime.runRegistry.onReleased((botId) => {
          poke(botId);
        });
      }
      if (!outboxTimer) {
        outboxTimer = setInterval(() => {
          void processOutboxOnce();
        }, OUTBOX_POLL_INTERVAL_MS);
        outboxTimer.unref?.();
      }
      if (!inboxSweepTimer) {
        inboxSweepTimer = setInterval(() => {
          if (!dependencies.db.isHealthy()) {
            return;
          }
          sweepAwaitingInstructionReminders();
          for (const botId of dependencies.db.listBotIdsWithQueuedInbox()) {
            poke(botId);
          }
        }, INBOX_SWEEP_INTERVAL_MS);
        inboxSweepTimer.unref?.();
      }
      if (!retentionTimer) {
        retentionTimer = setInterval(() => {
          if (!dependencies.db.isHealthy()) {
            return;
          }
          try {
            dependencies.db.purgeRetentionData();
          } catch (error) {
            console.warn('[ImDispatcher] Retention sweep failed:', error);
          }
        }, RETENTION_SWEEP_INTERVAL_MS);
        retentionTimer.unref?.();
      }
      if (dependencies.db.isHealthy()) {
        try {
          dependencies.db.purgeRetentionData();
        } catch (error) {
          console.warn('[ImDispatcher] Initial retention sweep failed:', error);
        }
      }
    },

    stop(): void {
      stopped = true;
      if (unsubscribeBotReleased) {
        unsubscribeBotReleased();
        unsubscribeBotReleased = null;
      }
      if (outboxTimer) {
        clearInterval(outboxTimer);
        outboxTimer = null;
      }
      if (inboxSweepTimer) {
        clearInterval(inboxSweepTimer);
        inboxSweepTimer = null;
      }
      if (dispatchAfterTimer) {
        clearTimeout(dispatchAfterTimer);
        dispatchAfterTimer = null;
      }
      for (const timer of busyResweepTimers.values()) {
        clearTimeout(timer);
      }
      busyResweepTimers.clear();
      turnInterrupts.clearAll();
      if (retentionTimer) {
        clearInterval(retentionTimer);
        retentionTimer = null;
      }
    },

    recoverAfterRestart(): {
      requeuedCount: number;
      expiredCount: number;
      needsReconciliationCount: number;
      cleanedOrphanSessionsCount: number;
    } {
      // Reconcile leftover session-creation intents from a hard crash before `im_conversations` commit (P2-4).
      let cleanedOrphanSessionsCount = 0;
      for (const intent of dependencies.db.listPendingSessionIntents()) {
        if (dependencies.db.isSessionReferencedByActiveConversation(intent.session_id)) {
          dependencies.db.deleteSessionIntent(intent.session_id);
          continue;
        }
        try {
          const orphan = sessionsDb.getSessionById(intent.session_id);
          // An interrupted intent is not permission to erase a retired conversation.
          if (isRetiredProvider(orphan?.provider)) continue;
          if (orphan) {
            sessionsDb.deleteSessionById(intent.session_id);
            cleanedOrphanSessionsCount += 1;
          }
          dependencies.db.deleteSessionIntent(intent.session_id);
        } catch (error) {
          console.error('[ImDispatcher] Failed to clean orphan session during restart recovery:', {
            sessionId: intent.session_id,
            error,
          });
        }
      }

      const recovered = dependencies.db.recoverAfterRestart();
      for (const row of recovered.needsReconciliation) {
        if (!isUserAuthorizedForDelivery(row.connection_id, row.external_user_id, row.principal_user_id).ok) {
          continue;
        }
        dependencies.db.enqueueOutboxIdempotent({
          inboxId: row.inbox_id,
          connectionId: row.connection_id,
          runId: row.run_id,
          segmentKey: 'terminal_notice',
          channelId: row.channel_id,
          threadTs: row.reply_thread_ts,
          externalUserId: row.external_user_id,
          principalUserId: row.principal_user_id,
          contentMarkdown: 'CloudCLI 在该回合运行期间重启，为避免重复执行有副作用的操作已停止自动重跑，请前往 CloudCLI 核对执行结果。',
        });
      }
      for (const row of recovered.expiredCancelled) {
        if (!isUserAuthorizedForDelivery(row.connection_id, row.external_user_id, row.principal_user_id).ok) {
          continue;
        }
        dependencies.db.enqueueOutboxIdempotent({
          inboxId: row.inbox_id,
          connectionId: row.connection_id,
          segmentKey: 'terminal_notice',
          channelId: row.channel_id,
          threadTs: row.reply_thread_ts,
          externalUserId: row.external_user_id,
          principalUserId: row.principal_user_id,
          contentMarkdown: 'CloudCLI 重启后该排队消息已超时，未执行，请重新发送。',
        });
      }
      sweepAwaitingInstructionReminders();
      scheduleNextDispatchWakeup();
      for (const botId of dependencies.db.listBotIdsWithQueuedInbox()) {
        poke(botId);
      }
      pokeOutbox();
      return {
        requeuedCount: recovered.requeued.length,
        expiredCount: recovered.expiredCancelled.length,
        needsReconciliationCount: recovered.needsReconciliation.length,
        cleanedOrphanSessionsCount,
      };
    },

    async handleStopCommand(input: {
      connection: ImConnectionRow;
      canonicalThreadKey: string;
      channelId: string;
      replyThreadTs: string | null;
      principalUserId: number;
    }): Promise<string> {
      const activeInbox = dependencies.db.findActiveRunningInbox(
        input.connection.connection_id,
        input.canonicalThreadKey,
      );
      if (activeInbox && activeInbox.principal_user_id !== input.principalUserId) {
        return '无权中止其他账号发起的回合。';
      }

      const convKey = makeConversationKey(input.connection.connection_id, input.canonicalThreadKey);
      turnInterrupts.resetForStop(convKey);
      const clearedPendingCount = dependencies.db.resetConversationInboundState(
        input.connection.connection_id,
        input.canonicalThreadKey,
        'Cancelled by /stop command.',
      );
      const cancelledQueued = dependencies.db.cancelQueuedInboxForConversation(
        input.connection.connection_id,
        input.canonicalThreadKey,
        'Cancelled by /stop command.',
      );
      for (const cancelled of cancelledQueued) {
        if (cancelled.source_message_ts) {
          void dependencies.connectionManager
            .removeReaction(input.connection.connection_id, {
              channelId: cancelled.channel_id,
              threadTs: cancelled.reply_thread_ts,
              messageTs: cancelled.source_message_ts,
              emoji: 'eyes',
            })
            .catch(() => console.warn('[IM] Could not update message reaction.'));
        }
      }

      if (!activeInbox) {
        if (cancelledQueued.length > 0) {
          return `已撤回 ${cancelledQueued.length} 条排队中的消息（当前无运行中的 IM 回合）。`;
        }
        if (clearedPendingCount > 0) {
          return '已清除暂存的待处理文件（当前无运行中的 IM 回合）。';
        }
        return '当前没有正在运行的 IM 回合或排队消息。';
      }

      if (!activeInbox.session_id || !activeInbox.run_id) {
        dependencies.db.markInboxTerminal(
          activeInbox.inbox_id,
          'cancelled',
          'CANCELLED_BY_STOP',
          'Cancelled before engine run started.',
        );
        return cancelledQueued.length > 0
          ? `已取消准备中的回合，并撤回 ${cancelledQueued.length} 条排队消息。`
          : '已取消准备中的回合。';
      }

      const abortResult = await abortDetachedChatTurn(
        { sessionId: activeInbox.session_id, expectedRunId: activeInbox.run_id },
        { runtime: dependencies.runtime },
      );

      if (abortResult.aborted) {
        return cancelledQueued.length > 0
          ? `已中止当前 IM 回合，并撤回 ${cancelledQueued.length} 条排队消息。`
          : '已中止当前 IM 回合。';
      }

      if (abortResult.reason === 'run_id_mismatch') {
        return '当前会话正在执行非本 IM 请求发起的回合，为避免误杀未执行中止。';
      }

      if (cancelledQueued.length > 0) {
        return `当前 IM 回合已结束，已撤回 ${cancelledQueued.length} 条排队消息。`;
      }
      return '未能中止当前回合（回合可能已结束）。';
    },
  };
}

export type ImDispatcher = ReturnType<typeof createImDispatcher>;
