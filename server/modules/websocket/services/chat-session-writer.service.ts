import { WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import type {
  AsyncQuestion,
  LLMProvider,
  NormalizedMessage,
  ProviderSessionIdReplacement,
  RealtimeClientConnection,
} from '@/shared/types.js';
import {
  clearSessionReplyPreview,
  notifyAsyncQuestion,
  notifyPermissionRequired,
  rememberSessionReplyPreview,
} from '@/modules/notifications/index.js';
import { stripBotContextEnvelope } from '@/shared/bot-context-envelope.js';
import { truncateNestedOutput } from '@/shared/message-unification.js';
import { enforceNormalizedMessageContract } from '@/shared/normalized-message-contract.js';
import {
  createCompleteMessage,
  createNormalizedMessage,
  compactProviderPayload,
  hasVisibleText,
  isMcpToolName,
  normalizeMcpToolResult,
} from '@/shared/utils.js';
import { ANTIGRAVITY_THINKING_STATUS } from '../../../../shared/protocol/chatEvents.js';

type ChatSessionWriterOptions = {
  connection: RealtimeClientConnection | null;
  /**
   * The audience to deliver to, when the session's channel owns it.
   *
   * The channel keeps one audience per session, so a run's writer and the
   * session's publish entry reach the same sockets. A writer without one keeps
   * a private audience, which is what the tests use.
   */
  audience?: Set<RealtimeClientConnection>;
  userId: string | number | null;
  provider: LLMProvider;
  /** Provider-native id when resuming an existing session, otherwise null. */
  providerSessionId: string | null;
  /**
   * Invoked the moment the provider runtime reveals its native session id
   * (either via `setSessionId` or a `session_created` event). The registry
   * persists the app-id-to-provider-id mapping from this callback. A
   * replacement descriptor means the engine abandoned the session the run
   * started on, so the registry repoints the row instead of only mapping it.
   */
  onProviderSessionId: (
    providerSessionId: string,
    replacement?: ProviderSessionIdReplacement,
  ) => void;
  /**
   * Remaps/sequences/buffers one outbound live event. Implemented by the chat
   * run registry; the writer never forwards a provider event untouched.
   * Returns `null` when the event must be dropped (duplicate terminal
   * `complete` after an abort already completed the run).
   */
  decorateOutboundEvent: (message: NormalizedMessage) => NormalizedMessage | null;
  /**
   * Further sockets to deliver to, read at every send. The run registry
   * returns the session's current audience once the run has completed: a
   * resident engine keeps reporting through the finished run's writer
   * (background task progress, the strip's `background_tasks` frames), and a
   * tab that reconnected after the round ended never joined this writer's own
   * audience, so it missed those reports until a reload. Called with the
   * frame being sent, since some frames go there regardless of the run's state.
   */
  extraAudience?: (message: NormalizedMessage) => Iterable<RealtimeClientConnection> | null;
  /**
   * What the user calls this session, for notification titles. A brand-new
   * session has no stored name yet, so the run's creator passes what it knows.
   */
  sessionName?: string | null;
  /**
   * The stable app session id this run belongs to, passed only by the run
   * registry (the session-channel writer omits it and records nothing).
   * Construction clears the session's notification reply preview — a new run
   * must not push the previous run's reply — and `send` keeps the preview
   * pointed at this run's last assistant text so the terminal push can carry
   * what the run actually said.
   */
  appSessionId?: string | null;
  /**
   * Raises the push notification for an approval card. Defaults to the
   * notification service; tests inject their own.
   */
  notifyPermissionRequest?: (info: {
    userId: string | number | null;
    provider: LLMProvider;
    sessionId: string | null;
    toolName?: string;
    toolInput?: unknown;
    requestId: string;
    sessionName?: string | null;
  }) => void;
  /**
   * Raises the push notification for a mid-turn question the engine asked
   * without stopping (`asyncQuestions` on an assistant row, today only Codex's
   * `request_user_input_async`). Defaults to the notification service; tests
   * inject their own.
   */
  notifyAsyncQuestion?: (info: {
    userId: string | number | null;
    provider: LLMProvider;
    sessionId: string | null;
    rowId: string;
    questions: AsyncQuestion[];
    sessionName?: string | null;
  }) => void;
  /**
   * Optional lifecycle observer for approval/question frames emitted on this
   * run (used by unattended scheduled runs to bound approval wait time across
   * all providers without modifying engine-specific bridges).
   */
  onPermissionLifecycle?: (event: {
    kind: 'requested' | 'cancelled';
    requestId: string;
    toolName?: string;
  }) => void;
  /**
   * Optional lifecycle observer for compaction status frames (`outbound.compact`)
   * emitted on this run, used to trigger immediate Bot consolidation once a
   * manual `/compact` or automatic context compaction finishes cleanly.
   */
  onCompactionLifecycle?: (event: {
    phase: 'running' | 'done' | 'failed';
    trigger?: 'manual' | 'auto';
  }) => void;
  /**
   * Optional in-process observer invoked synchronously with every normalized,
   * sequenced outbound frame emitted for this run (used by IM channels to mirror
   * replies and permission requests without spoofing a WebSocket connection).
   */
  onOutboundEvent?: (message: NormalizedMessage) => void;
  /** Current-run guard for the non-replayable WebSocket-only activity signal. */
  canSendThinkingProgress?: () => boolean;
};

/**
 * Gateway writer handed to provider runtimes instead of a raw websocket writer.
 *
 * It exposes the exact same surface as `WebSocketWriter` (`send`,
 * `setSessionId`, `getSessionId`, `updateWebSocket`, `userId`,
 * `isWebSocketWriter`) so the provider runtime adapters need zero changes —
 * but everything that flows through
 * it is translated from the provider's world into the app's protocol:
 *
 * - `session_created` events are swallowed and turned into a provider-id
 *   mapping; the frontend never learns provider-native ids.
 * - every other event gets `sessionId` remapped to the app session id and a
 *   per-run `seq` assigned before being forwarded.
 * - `setSessionId(...)` calls (used by runtimes to label captured ids) are
 *   intercepted and recorded as the provider-id mapping as well. A call that
 *   carries a replacement descriptor (the engine abandoned the run's session)
 *   also repoints the app row onto the new transcript.
 */
export class ChatSessionWriter {
  userId: string | number | null;
  /**
   * Some runtimes feature-detect their writer with this flag; keep it so the
   * gateway writer is a drop-in replacement for `WebSocketWriter`.
   */
  isWebSocketWriter = true;

  private readonly options: ChatSessionWriterOptions;
  /**
   * Every socket currently watching this run, not just the one that started
   * it. A session can legitimately be open in more than one place — a second
   * browser tab, a phone alongside a laptop, the desktop app beside the web
   * app — and each of those subscribes through `attachConnection`.
   *
   * Holding a single connection here meant the newest subscriber took the
   * stream away from everyone before it, so a second tab silently froze
   * mid-run and only caught up on the next REST history refresh.
   */
  private readonly connections: Set<RealtimeClientConnection>;
  /**
   * The provider-native session id as the runtime knows it. Kept locally
   * (besides the registry) because runtimes read it back via `getSessionId()`
   * to label their own outgoing events — those labels are remapped on send
   * anyway, but the runtime-visible value must stay provider-native.
   */
  private providerSessionId: string | null;
  /**
   * Maps live `tool_use` call ids to their tool names so subsequent standalone
   * `tool_result` frames from MCP tools can be unwrapped uniformly before broadcast.
   */
  private readonly toolNamesByCallId = new Map<string, string>();

  constructor(options: ChatSessionWriterOptions) {
    this.options = options;
    this.connections = options.audience ?? new Set<RealtimeClientConnection>();
    // A run started by a timer has no audience yet. Everything still goes
    // through `decorateOutboundEvent` into the run's replay buffer, so a
    // client that subscribes mid-run catches up from the beginning.
    if (options.connection) {
      this.connections.add(options.connection);
    }
    this.userId = options.userId;
    this.providerSessionId = options.providerSessionId;
    // A new run starts from a clean notification slate: without this, a
    // text-less follow-up run would push the previous run's reply.
    if (options.appSessionId) {
      clearSessionReplyPreview(options.appSessionId);
    }
  }

  /** Only current Antigravity chat runs may signal activity to connected web clients.
   * No payload supplied by the engine is copied; bypasses replay and outbound observers. */
  sendThinkingProgress({ id, active }: { id: string; active: boolean }): void {
    if (this.options.provider !== 'antigravity' || !this.options.appSessionId
      || this.options.canSendThinkingProgress?.() !== true) return;
    this.forward(createNormalizedMessage({
      id,
      kind: 'status',
      text: active ? ANTIGRAVITY_THINKING_STATUS.started : ANTIGRAVITY_THINKING_STATUS.ended,
      provider: 'antigravity',
      sessionId: this.options.appSessionId,
    }));
  }

  send(data: unknown): void {
    // The wire contract is enforced here rather than trusted: two provider
    // runtimes are `.js` files the compiler never type-checks, so this is the
    // last place an undeclared field can be stopped before a renderer starts
    // depending on it.
    const checked = enforceNormalizedMessageContract(compactProviderPayload(data));
    if (!checked.ok) {
      console.error(
        `[ChatSessionWriter] Dropping outbound payload from ${this.options.provider}: ${checked.reason}`,
        data,
      );
      return;
    }
    if (checked.contractViolations.length > 0) {
      console.error(
        `[ChatSessionWriter] ${this.options.provider} broke the row-identity contract: `
        + `${checked.contractViolations.join('; ')}.`,
      );
    }
    if (checked.strippedKeys.length > 0) {
      console.error(
        `[ChatSessionWriter] ${this.options.provider} emitted fields the wire contract does not declare, `
        + `stripped before sending: ${checked.strippedKeys.join(', ')}. `
        + 'Declare them in shared/protocol/chatEvents.ts or stop emitting them.',
      );
    }

    const message = checked.message;

    // Strip server-injected `[CloudCLI Bot Context]` envelopes from live echoed
    // user prompts here so realtime frames match REST history (`prepareTranscriptMessages`)
    // uniformly across all engines without per-provider frontend branches.
    if (message.kind === 'text' && message.role === 'user' && typeof message.content === 'string') {
      const stripped = stripBotContextEnvelope(message.content);
      if (stripped) {
        message.content = stripped.strippedText;
        message.botContextBadge = stripped.badge;
      }
    }

    // Track MCP tool calls and unwrap live MCP tool results uniformly so realtime
    // frames match REST history (`prepareTranscriptMessages`) across all engines.
    if (message.kind === 'tool_use' && message.toolId && message.toolName) {
      if (this.toolNamesByCallId.size >= 512) {
        const oldestKey = this.toolNamesByCallId.keys().next().value;
        if (oldestKey !== undefined) {
          this.toolNamesByCallId.delete(oldestKey);
        }
      }
      this.toolNamesByCallId.set(message.toolId, message.toolName);
      if (isMcpToolName(message.toolName) && message.toolResult) {
        const normalized = normalizeMcpToolResult(message.toolResult.content, {
          isError: message.toolResult.isError,
          existingToolUseResult: message.toolResult.toolUseResult,
        });
        message.toolResult = {
          ...message.toolResult,
          content: normalized.content,
          isError: normalized.isError,
          ...(normalized.toolUseResult !== undefined
            ? { toolUseResult: truncateNestedOutput(normalized.toolUseResult) }
            : {}),
        };
      }
    } else if (message.kind === 'tool_result') {
      const resolvedToolName = message.toolName ?? (message.toolId ? this.toolNamesByCallId.get(message.toolId) : undefined);
      if (isMcpToolName(resolvedToolName)) {
        const normalized = normalizeMcpToolResult(message.content ?? message.toolResult?.content, {
          isError: Boolean(message.isError || message.toolResult?.isError),
          existingToolUseResult: message.toolUseResult ?? message.toolResult?.toolUseResult,
        });
        const safeStructured = normalized.toolUseResult !== undefined
          ? truncateNestedOutput(normalized.toolUseResult)
          : undefined;
        message.content = normalized.content;
        message.isError = normalized.isError;
        if (safeStructured !== undefined) {
          message.toolUseResult = safeStructured;
        }
        if (message.toolResult) {
          message.toolResult = {
            ...message.toolResult,
            content: normalized.content,
            isError: normalized.isError,
            ...(safeStructured !== undefined ? { toolUseResult: safeStructured } : {}),
          };
        }
      }
    }

    if (message.kind === 'session_created') {
      const announcedId =
        typeof message.newSessionId === 'string' && message.newSessionId
          ? message.newSessionId
          : message.sessionId;
      if (announcedId) {
        this.captureProviderSessionId(announcedId);
      }
      // Swallowed on purpose: the frontend already has the stable app session
      // id, so there is no client-side handoff to perform anymore.
      return;
    }

    const outbound = this.options.decorateOutboundEvent(message);
    if (outbound) {
      this.forward(outbound);
      this.emitOutboundObserver(outbound);
      // Every engine's reply text crosses this one point, so this is where
      // the notification reply preview stays current for the run's terminal
      // push — whatever the engine, and without each runtime having to track
      // it. Same-id re-sends (streaming upserts) overwrite, so the preview
      // ends up holding the last segment's final body. Card-tied rows are a
      // subagent's traffic (codex agent threads, opencode child frames, agy
      // agent tails, claude SDK sidechains), never the main reply; a
      // compaction's status row and its summary are not this run's answer either.
      if (
        this.options.appSessionId
        && outbound.kind === 'text'
        && outbound.role === 'assistant'
        && !outbound.parentToolUseId
        && !outbound.compact
        && !outbound.isCompactSummary
        && hasVisibleText(outbound.content ?? '')
      ) {
        rememberSessionReplyPreview(this.options.appSessionId, outbound.content ?? '');
      }
      if (outbound.compact) {
        this.options.onCompactionLifecycle?.({
          phase: outbound.compact.phase,
          ...(outbound.compact.trigger ? { trigger: outbound.compact.trigger } : {}),
        });
      }
      // Every engine's approval and question cards pass through here, so this
      // is the one place that tells the user something waits for them, whether
      // or not a page is open.
      if (outbound.kind === 'permission_request' && outbound.requestId) {
        (this.options.notifyPermissionRequest ?? notifyPermissionRequired)({
          userId: this.userId,
          provider: this.options.provider,
          sessionId: outbound.sessionId ?? null,
          toolName: outbound.toolName,
          toolInput: outbound.input ?? null,
          requestId: outbound.requestId,
          sessionName: this.options.sessionName ?? null,
        });
        this.options.onPermissionLifecycle?.({
          kind: 'requested',
          requestId: outbound.requestId,
          toolName: outbound.toolName,
        });
      } else if (outbound.kind === 'permission_cancelled' && outbound.requestId) {
        this.options.onPermissionLifecycle?.({
          kind: 'cancelled',
          requestId: outbound.requestId,
        });
      } else if (outbound.kind === 'text' && outbound.role === 'assistant' && outbound.asyncQuestions?.length) {
        // A mid-turn question never blocks the run, so nothing else pushes for
        // it — without this an offline user learns of the question only when
        // the whole run stops. One push per asking row; the orchestrator's
        // dedupe key (row id) collapses a re-sent row.
        (this.options.notifyAsyncQuestion ?? notifyAsyncQuestion)({
          userId: this.userId,
          provider: this.options.provider,
          sessionId: outbound.sessionId ?? null,
          rowId: outbound.id,
          questions: outbound.asyncQuestions,
          sessionName: this.options.sessionName ?? null,
        });
      }
    }
  }

  /**
   * Emits the synthetic terminal `complete` for runs that ended without one
   * (runtime crash before completing, or user abort).
   */
  sendComplete(opts: { exitCode: number; aborted?: boolean }): void {
    const message = createCompleteMessage({
      provider: this.options.provider,
      sessionId: this.providerSessionId,
      exitCode: opts.exitCode,
      aborted: opts.aborted,
    });
    const outbound = this.options.decorateOutboundEvent(message);
    if (outbound) {
      this.forward(outbound);
      this.emitOutboundObserver(outbound);
    }
  }

  private emitOutboundObserver(outbound: NormalizedMessage): void {
    if (!this.options.onOutboundEvent) {
      return;
    }
    try {
      this.options.onOutboundEvent(outbound);
    } catch (error) {
      console.warn('[ChatSessionWriter] Outbound observer failed:', error);
    }
  }

  /**
   * Adds a socket to the run's live audience. Named for the `WebSocketWriter`
   * method it stands in for, so runtime adapters keep working unchanged —
   * but it adds rather than replaces.
   */
  updateWebSocket(newConnection: RealtimeClientConnection): void {
    this.connections.add(newConnection);
  }

  setSessionId(sessionId: string, replacement?: ProviderSessionIdReplacement): void {
    this.captureProviderSessionId(sessionId, replacement);
  }

  getSessionId(): string | null {
    return this.providerSessionId;
  }

  private captureProviderSessionId(
    providerSessionId: string,
    replacement?: ProviderSessionIdReplacement,
  ): void {
    if (!providerSessionId || this.providerSessionId === providerSessionId) {
      return;
    }

    this.providerSessionId = providerSessionId;
    this.options.onProviderSessionId(providerSessionId, replacement);
  }

  private forward(message: NormalizedMessage): void {
    const payload = JSON.stringify(message);

    // Sending is also when dead sockets get collected: a refreshed tab leaves
    // its old connection behind, and without dropping it here the set would
    // grow for the whole life of the run. Deleting during iteration is safe
    // for a Set — the removed entry is simply not revisited.
    for (const connection of this.connections) {
      if (connection.readyState === WS_OPEN_STATE) {
        connection.send(payload);
      } else {
        this.connections.delete(connection);
      }
    }
    for (const connection of this.options.extraAudience?.(message) ?? []) {
      if (!this.connections.has(connection) && connection.readyState === WS_OPEN_STATE) {
        connection.send(payload);
      }
    }
  }
}
