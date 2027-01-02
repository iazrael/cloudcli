/**
 * Session Timeline Store
 *
 * Framework-free owner of one app's chat timelines using a three-zone
 * single-owner turn model:
 *
 * - Zone 1 (`serverMessages`): persisted authoritative history from REST,
 *   supporting tail refreshes and older-page prepends.
 * - Zone 2 (`liveOverlay`): optional temporary live state for ONLY the single
 *   active or settling turn (or background spontaneous report). In normal
 *   `full_turn` mode it exclusively owns rendering after `baseServerRowId`, so
 *   partial persisted rows of the same turn never interleave beside live rows.
 *   Once the turn completes and persisted history catches up, the entire
 *   overlay is atomically cleared (`liveOverlay = null`).
 * - Zone 3 (`ephemeralNotices`): never-persisted local notices and errors
 *   (`protocol_error_*`, `__replay_recovery_error_*`, local slash-command
 *   output, and unpersisted terminal error cards), excluded from history
 *   reconciliation.
 *
 * Two hard invariants keep the scroll geometry stable — they are contracts
 * with the transcript renderer, not implementation details, and every method
 * must preserve them:
 *
 * 1. Prepending an older page (or replacing the tail) must reuse the cached
 *    row objects for unchanged content: byte-equal rows keep their identity,
 *    so React memo, the conversion cache, and the DOM stay anchored.
 * 2. A row update is either an in-place upsert (thinking / tool_use /
 *    streaming rows, keyed by message id or toolId) or a whole-array replace
 *    that preserves equivalent rows' identities. There is no third way.
 *
 * Consumer: `useSessionStore` (the React adapter) is the only production
 * consumer; `sessionTimelineStore.test.ts` and `sessionTimelineSequences.test.ts`
 * drive it directly with scripted pages and frames.
 */

import { SessionEventReplay } from '@/modules/chat/utils/sessionEventReplay';
import { sideQuestionStore } from '@/modules/chat/hooks/useSideQuestions';
import { isVolatileMessageId } from '@shared/protocol/messageKinds';
import { authenticatedFetch } from '@/shared/api';
import type {
  ActiveBackgroundTask,
  ApprovalNoteStatus,
  LLMProvider,
  NormalizedMessage,
  ServerEvent,
} from '@/shared/types';
import {
  isChatSubscribedEvent,
  isNormalizedMessageEvent,
  isProtocolErrorEvent,
  readFrameSeq,
  readFrameSessionId,
} from '@shared/protocol/frameNarrowing';
import type { ChatSubscribedEvent } from '@shared/protocol/frames';
import {
  isOptimisticPromptRow,
  upsertToolUseRow,
} from '@/modules/chat/utils/sessionMessageReconciliation';
import { isThinkingRowEchoOnServer, upsertThinkingRow } from '@/modules/chat/utils/sessionThinkingRows';
import {
  claimExactServerToolCall,
  claimMatchingServerToolCall,
  collectServerToolCalls,
} from '@/modules/chat/utils/toolIdentity';
import {
  buildSessionMessagesUrl,
  hasReachedCachedTailTimeBoundary,
  mergeLatestServerPage,
  mergeOlderServerPage,
  normalizedRowsEquivalent,
  planLatestPageBridge,
  resolveLatestPagePagination,
  SESSION_MESSAGES_PAGE_SIZE,
} from '@/modules/chat/utils/sessionMessagePagination';
import type { SessionMessagesRequestOptions } from '@/modules/chat/utils/sessionMessagePagination';
import {
  readMessageTime,
  reconcileProviderRowText,
} from '@/modules/chat/utils/sessionMessageTurnDedupe';

// ─── Per-session slot ────────────────────────────────────────────────────────

export type SessionStatus = 'idle' | 'loading' | 'streaming' | 'error';

export type LiveTurnOwnership = 'full_turn' | 'tail_append';

export type LiveTurnPhase = 'running' | 'settling';

export type LiveTurnOverlay = {
  /** Live rows belonging to the active or settling turn interval. */
  rows: NormalizedMessage[];
  /**
   * `full_turn` exclusively owns everything after `baseServerRowId`.
   * `tail_append` is the degraded fallback for stale reconnects, mid-run
   * observers without a client base anchor, or spontaneous background reports.
   */
  ownership: LiveTurnOwnership;
  /**
   * Last persisted row id before this turn began:
   * - `string`: exact server anchor id;
   * - `null`: first turn of an empty session;
   * - `undefined`: unknown anchor (forces `tail_append`).
   */
  baseServerRowId: string | null | undefined;
  /** Whether `serverMessages` was non-empty when the overlay started. */
  hadServerHistoryAtStart: boolean;
  /** Server timestamp of the anchor row, when this page had loaded it. */
  baseServerTimestamp?: string;
  /** Rows the session's persisted history held when the anchor was its last. */
  baseServerTotal?: number;
  phase: LiveTurnPhase;
  completeOutcome?: { success: boolean; aborted: boolean };
  /** Bounded retry counter while waiting for disk persistence after `complete`. */
  settleAttempts: number;
  /** True for spontaneous background reports emitted outside any foreground run. */
  isBackgroundReport: boolean;
  /** Placeholder row holding the latest closed streamed segment awaiting engine adoption. */
  streamingPlaceholderId: string | null;
  /** Optional server run id reported by `chat_subscribed`. */
  runId?: string;
  /** Client clock when this live turn started (guards stale idle `chat_subscribed` acks). */
  startedAt: number;
};

type ActiveRunContext = {
  runId?: string;
  baseRowId?: string | null;
  replayCompleteForCurrentRun?: boolean;
};

export type SessionSlot = {
  /** Zone 1: persisted authoritative history from REST. */
  serverMessages: NormalizedMessage[];
  /** Zone 2: temporary live state for the active or settling turn, or null when idle. */
  liveOverlay: LiveTurnOverlay | null;
  /** Zone 3: never-persisted local notices and error cards. */
  ephemeralNotices: NormalizedMessage[];
  /** True when the session was just created empty via POST /sessions (distinct from an unhydrated existing session). */
  confirmedEmpty: boolean;
  /** True when the latest `fetchFromServer` / `refreshLatestFromServer` left a settling overlay awaiting a retry. */
  lastSettleNeedsRetry: boolean;
  /** Counts streamed segments so placeholders receive distinct ids. */
  streamedSegmentCount: number;
  /** Latest active-run metadata received from `chat_subscribed`. */
  activeRunContext: ActiveRunContext | null;
  /** Whether the server currently reports a foreground run in progress. */
  serverReportedProcessing: boolean;
  merged: NormalizedMessage[];
  /** @internal Cache-invalidation refs for computeMerged */
  _lastServerRef: NormalizedMessage[];
  _lastOverlayRef: LiveTurnOverlay | null;
  _lastOverlayRowsRef: NormalizedMessage[] | null;
  _lastEphemeralRef: NormalizedMessage[];
  _lastHasMore: boolean;
  /**
   * @internal Serializes history reads for this session so an older-page
   * request calculates its offset after any latest-page refresh completes.
   */
  _historyMutationQueue: Promise<void>;
  status: SessionStatus;
  fetchedAt: number;
  total: number;
  hasMore: boolean;
  offset: number;
  tokenUsage: unknown;
  backgroundTasks: ActiveBackgroundTask[];
  /** Reply completion is separate from card removal, so queued input cannot interrupt it. */
  backgroundWorkPending?: boolean;
  /** Client clock when the session last entered background waiting; set exactly while it waits. */
  backgroundWorkSince?: number;
  /**
   * False when the server said `chat.abort` can no longer stop this work (a
   * ZCode agent outliving its turn); undefined means stoppable.
   */
  backgroundCanInterrupt?: boolean;
  /**
   * False when the server said a message sent during this work does not
   * disturb it (Claude takes it as a turn of the held process); undefined
   * means the message waits for the work.
   */
  backgroundWorkQueuesInput?: boolean;
};

const EMPTY: NormalizedMessage[] = [];
const SESSION_HISTORY_REQUEST_TIMEOUT_MS = 30_000;
const STALE_THRESHOLD_MS = 30_000;
/** Nested rows a live overlay keeps (see `shedNestedOverlayRows`); the turn's own rows do not count. */
const MAX_LIVE_NESTED_ROWS = 500;
const MAX_EPHEMERAL_NOTICES = 50;
const MAX_SETTLE_ATTEMPTS = 3;
const REPLAY_BACKLOG_TIMEOUT_MS = 3_000;

function createEmptySlot(): SessionSlot {
  return {
    serverMessages: EMPTY,
    liveOverlay: null,
    ephemeralNotices: EMPTY,
    confirmedEmpty: false,
    lastSettleNeedsRetry: false,
    streamedSegmentCount: 0,
    activeRunContext: null,
    serverReportedProcessing: false,
    merged: EMPTY,
    _lastServerRef: EMPTY,
    _lastOverlayRef: null,
    _lastOverlayRowsRef: null,
    _lastEphemeralRef: EMPTY,
    _lastHasMore: false,
    status: 'idle',
    fetchedAt: 0,
    total: 0,
    hasMore: false,
    offset: 0,
    tokenUsage: null,
    _historyMutationQueue: Promise.resolve(),
    backgroundTasks: [],
  };
}

export type SessionHistoryPage = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  tokenUsage?: unknown;
};

/**
 * History-page transport. The production default goes through
 * `authenticatedFetch`; tests inject scripted pages so timeline sequences run
 * without a server.
 */
export type SessionPageFetcher = (
  sessionId: string,
  options: SessionMessagesRequestOptions,
) => Promise<SessionHistoryPage>;

/**
 * Bounded request timeout that also works on WebKit < 16 (e.g. iPadOS 15.4),
 * where `AbortSignal.timeout` does not exist and calling it throws before the
 * request is even started. The caller must invoke `dispose()` once the request
 * settles so the fallback timer does not linger; the native path has no timer
 * to clean up.
 */
export function createRequestTimeoutSignal(ms: number): {
  signal: AbortSignal;
  dispose: () => void;
} {
  if (typeof AbortSignal.timeout === 'function') {
    return { signal: AbortSignal.timeout(ms), dispose: () => undefined };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return {
    signal: controller.signal,
    dispose: () => clearTimeout(timer),
  };
}

/**
 * The default transport: one bounded page from the provider sessions
 * endpoint (the standard `{ success, data }` envelope).
 */
export const requestSessionHistoryPage: SessionPageFetcher = async (sessionId, options) => {
  const timeout = createRequestTimeoutSignal(SESSION_HISTORY_REQUEST_TIMEOUT_MS);
  try {
    const response = await authenticatedFetch(buildSessionMessagesUrl(sessionId, options), {
      signal: timeout.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);

    const body = await response.json();
    const data = body?.data ?? body;
    const messages: NormalizedMessage[] = Array.isArray(data.messages) ? data.messages : [];

    if (Array.isArray(data.sideQuestions)) {
      sideQuestionStore.replaceForSession(sessionId, data.sideQuestions);
    }

    return {
      messages,
      total: typeof data.total === 'number' ? data.total : messages.length,
      hasMore: Boolean(data.hasMore),
      ...(
        data && typeof data === 'object' && 'tokenUsage' in data
          ? { tokenUsage: data.tokenUsage }
          : {}
      ),
    };
  } finally {
    timeout.dispose();
  }
};

export type LatestHistoryRefreshResult = {
  applied: boolean;
  changed: boolean;
  deferred: boolean;
  /** True when a settling turn still awaits disk catch-up and should retry. */
  needsSettleRetry: boolean;
  /** Number of settle refresh attempts already consumed for the current overlay. */
  settleAttempts: number;
};

export type CanRequestHistory = () => boolean;

function hasEquivalentTokenUsage(left: unknown, right: unknown): boolean {
  return Object.is(left, right) || JSON.stringify(left) === JSON.stringify(right);
}

function enqueueHistoryMutation<T>(
  slot: SessionSlot,
  operation: () => Promise<T>,
): Promise<T> {
  const result = slot._historyMutationQueue.then(operation);
  slot._historyMutationQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

function buildStreamedTextPlaceholderId(sessionId: string, segment: number): string {
  return `__streamed_${sessionId}_${segment}`;
}

function isSubagentStep(message: NormalizedMessage | null): boolean {
  return Boolean(message?.parentToolUseId);
}

function isStreamedTextPlaceholder(message: NormalizedMessage): boolean {
  return message.id.startsWith('__streamed_');
}

function isOpenStreamRow(message: NormalizedMessage): boolean {
  return message.id.startsWith('__streaming_');
}

function isSyntheticFinalizedRow(message: NormalizedMessage): boolean {
  return message.kind === 'tool_result' && message.id.startsWith('__finalized_');
}

function isEphemeralNoticeId(id: string): boolean {
  return id.startsWith('protocol_error_') || id.startsWith('__replay_recovery_error_');
}

function isTopLevelUserRow(message: NormalizedMessage): boolean {
  return !message.parentToolUseId && message.kind === 'text' && message.role === 'user';
}

function isTopLevelAssistantTextRow(message: NormalizedMessage): boolean {
  return !message.parentToolUseId
    && ((message.kind === 'text' && message.role === 'assistant') || message.kind === 'stream_delta');
}

function isSubstantiveOutputRow(message: NormalizedMessage): boolean {
  if (message.parentToolUseId) return false;
  if (isSyntheticFinalizedRow(message)) return false;
  if (message.kind === 'text') return message.role === 'assistant';
  return (
    message.kind === 'stream_delta'
    || message.kind === 'tool_use'
    || message.kind === 'thinking'
    || message.kind === 'error'
    || message.kind === 'task_notification'
    || message.kind === 'interactive_prompt'
  );
}

function hasStableEngineRowId(id: string): boolean {
  return (
    !id.startsWith('local_')
    && !id.startsWith('__streamed_')
    && !id.startsWith('__streaming_')
    && !id.startsWith('__finalized_')
    && !isVolatileMessageId(id)
  );
}

function compactText(text: string | undefined): string {
  return (text ?? '').replace(/\s+/g, '');
}

/**
 * Index of the last row persisted before the turn, for a history page that no
 * longer contains the anchor row; -1 when the page lies entirely inside the
 * turn, so the anchor was paged out.
 *
 * An anchor also disappears when its row was rewritten under another id. Such
 * a page still reaches back before the turn: one of its rows is as old as the
 * anchor, or it holds more rows than history has gained since. Without telling
 * the two apart, a prompt that is not persisted yet looks like one that was
 * paged out together with the anchor, and would be dropped from the screen.
 */
function findRewrittenAnchorIndex(
  serverMessages: NormalizedMessage[],
  overlay: LiveTurnOverlay,
  total: number,
): number {
  const anchorTime = Date.parse(overlay.baseServerTimestamp ?? '');
  for (let index = serverMessages.length - 1; index >= 0; index -= 1) {
    if (Date.parse(serverMessages[index].timestamp) <= anchorTime) {
      return index;
    }
  }
  if (overlay.baseServerTotal === undefined) {
    return -1;
  }
  const rowsGained = Math.max(0, total - overlay.baseServerTotal);
  return Math.max(-1, serverMessages.length - rowsGained - 1);
}

/**
 * Resolves the server slice index (`cutIdx`) for a `full_turn` overlay.
 * Returns `{ mode: 'full_turn', cutIdx }` when the boundary is valid, or
 * `{ mode: 'tail_append' }` when the anchor is unknown or was rewritten away.
 */
function resolveFullTurnCut(
  serverMessages: NormalizedMessage[],
  overlay: LiveTurnOverlay,
  hasMore: boolean,
  total: number,
): { mode: 'full_turn'; cutIdx: number } | { mode: 'tail_append' } {
  if (overlay.ownership !== 'full_turn') {
    return { mode: 'tail_append' };
  }
  const anchor = overlay.baseServerRowId;
  if (anchor === undefined) {
    return { mode: 'tail_append' };
  }
  if (anchor === null) {
    return { mode: 'full_turn', cutIdx: -1 };
  }
  const index = serverMessages.findIndex((row) => row.id === anchor);
  if (index >= 0) {
    return { mode: 'full_turn', cutIdx: index };
  }
  // A long turn can push the anchor out of the newest page window. When we
  // know history was loaded at turn start and older pages exist, the current
  // newest page sits entirely after the anchor, unless the anchor row was
  // merely rewritten.
  if (hasMore && overlay.hadServerHistoryAtStart) {
    return { mode: 'full_turn', cutIdx: findRewrittenAnchorIndex(serverMessages, overlay, total) };
  }
  return { mode: 'tail_append' };
}

/**
 * Extracts the persisted rows belonging to the turn owned by `overlay`, plus
 * whether `baseServerRowId` has scrolled past the newest loaded page window.
 */
function resolveServerTurnRows(
  serverMessages: NormalizedMessage[],
  overlay: LiveTurnOverlay,
  hasMore: boolean,
  total: number,
): { rows: NormalizedMessage[]; anchorScrolledOut: boolean } {
  if (serverMessages.length === 0) {
    return { rows: EMPTY, anchorScrolledOut: false };
  }

  const anchor = overlay.baseServerRowId;
  if (anchor === null) {
    return { rows: serverMessages, anchorScrolledOut: false };
  }
  if (typeof anchor === 'string') {
    const anchorIndex = serverMessages.findIndex((row) => row.id === anchor);
    if (anchorIndex >= 0) {
      return { rows: serverMessages.slice(anchorIndex + 1), anchorScrolledOut: false };
    }
    if (hasMore && overlay.hadServerHistoryAtStart) {
      const rewrittenIndex = findRewrittenAnchorIndex(serverMessages, overlay, total);
      return rewrittenIndex >= 0
        ? { rows: serverMessages.slice(rewrittenIndex + 1), anchorScrolledOut: false }
        : { rows: serverMessages, anchorScrolledOut: true };
    }
  }

  // Fallback for `tail_append` (no client base anchor or anchor rewritten):
  // find the earliest persisted row matching any live row identity, or the
  // newest persisted user row.
  let earliestMatch = -1;
  const liveIds = new Set(
    overlay.rows
      .map((row) => row.id)
      .filter((id) => hasStableEngineRowId(id)),
  );
  const liveToolIds = new Set(
    overlay.rows
      .filter((row) => row.kind === 'tool_use' && Boolean(row.toolId))
      .map((row) => row.toolId as string),
  );
  const liveKeys = new Set(
    overlay.rows
      .map((row) => row.providerRowKey)
      .filter((key): key is string => Boolean(key)),
  );

  for (let i = 0; i < serverMessages.length; i++) {
    const row = serverMessages[i];
    if (
      liveIds.has(row.id)
      || (row.kind === 'tool_use' && row.toolId && liveToolIds.has(row.toolId))
      || (row.providerRowKey && liveKeys.has(row.providerRowKey))
    ) {
      earliestMatch = i;
      break;
    }
  }

  if (earliestMatch >= 0) {
    // Walk back to include the user prompt opening that turn when present.
    for (let i = earliestMatch; i >= 0; i--) {
      if (isTopLevelUserRow(serverMessages[i])) {
        return { rows: serverMessages.slice(i), anchorScrolledOut: false };
      }
    }
    return { rows: serverMessages.slice(earliestMatch), anchorScrolledOut: false };
  }

  for (let i = serverMessages.length - 1; i >= 0; i--) {
    if (isTopLevelUserRow(serverMessages[i])) {
      return { rows: serverMessages.slice(i), anchorScrolledOut: false };
    }
  }
  return { rows: EMPTY, anchorScrolledOut: false };
}

/**
 * Checks whether any persisted row in `serverTurnRows` is still explicitly
 * truncated relative to the fuller body held in `liveRows` (protects
 * Antigravity `transcript_full.jsonl` catch-up lag).
 */
function hasTruncatedPersistedLag(
  liveRows: NormalizedMessage[],
  serverTurnRows: NormalizedMessage[],
): boolean {
  const truncatedServerTexts = serverTurnRows.filter(
    (row) =>
      row.kind === 'text'
      && row.role === 'assistant'
      && row.contentCompleteness === 'truncated',
  );
  if (truncatedServerTexts.length === 0) {
    return false;
  }

  for (const live of liveRows) {
    if (!isTopLevelAssistantTextRow(live)) continue;
    const liveBody = (live.content || '').trim();
    if (!liveBody) continue;

    if (live.providerRowKey) {
      if (reconcileProviderRowText(live, serverTurnRows).winner === 'realtime') {
        return true;
      }
      continue;
    }

    // Unkeyed stream segment (e.g. Antigravity ACP): hold off handoff while a
    // truncated persisted assistant row is a strict prefix of the live body.
    for (const srv of truncatedServerTexts) {
      if (srv.provider !== live.provider) continue;
      const serverBody = (srv.content || '').trim();
      if (serverBody.length > 0 && liveBody.length > serverBody.length && liveBody.startsWith(serverBody)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Evaluates whether a settling successful turn has caught up on disk, guarding
 * against premature handoff mid-way through a multi-step turn where earlier
 * steps were already persisted before the final reply was flushed.
 */
function isSuccessfulTurnPersisted(
  overlay: LiveTurnOverlay,
  serverTurnRows: NormalizedMessage[],
  anchorScrolledOut = false,
): boolean {
  if (hasTruncatedPersistedLag(overlay.rows, serverTurnRows)) {
    return false;
  }

  const liveTopUsers = overlay.rows.filter(isTopLevelUserRow);

  let serverAfterLastUser = serverTurnRows;
  if (liveTopUsers.length > 0) {
    const lastLiveUser = liveTopUsers[liveTopUsers.length - 1];
    if (hasStableEngineRowId(lastLiveUser.id)) {
      // A live user row with a stable engine id (e.g. mid-turn `chat.steer`
      // UUID or Codex prompt echo) must be matched by exact id so a mid-run
      // observer tab cannot mistake the opening prompt for the steered prompt.
      const matchedIndex = serverTurnRows.findIndex((row) => row.id === lastLiveUser.id);
      if (matchedIndex < 0) {
        // When a >100-row turn scrolled even the steered prompt off the page
        // (extremely rare), only allow the scroll-out bypass when the last
        // live user was the opening prompt, not a late steer without a match.
        if (!(anchorScrolledOut && liveTopUsers.length === 1)) {
          return false;
        }
      } else {
        serverAfterLastUser = serverTurnRows.slice(matchedIndex + 1);
      }
    } else if (!anchorScrolledOut) {
      // Pair the live prompts against their own persisted copies in order.
      // Engine-injected user rows (task notifications, attachments) do not
      // correspond to a live prompt and must not satisfy the pairing; keeping
      // the overlay until the real copy lands keeps the user bubble on screen.
      let searchFrom = 0;
      let correspondingIndex = -1;
      for (const liveUser of liveTopUsers) {
        const matchIndex = serverTurnRows.findIndex((row, index) => (
          index >= searchFrom
          && isTopLevelUserRow(row)
          && isPersistedCopyOfUserPrompt(liveUser, row)
        ));
        if (matchIndex < 0) {
          return false;
        }
        correspondingIndex = matchIndex;
        searchFrom = matchIndex + 1;
      }
      serverAfterLastUser = serverTurnRows.slice(correspondingIndex + 1);
    }
  }

  let liveAfterLastUser = overlay.rows;
  if (liveTopUsers.length > 0) {
    const lastLiveUser = liveTopUsers[liveTopUsers.length - 1];
    const lastLiveUserIndex = overlay.rows.lastIndexOf(lastLiveUser);
    liveAfterLastUser = overlay.rows.slice(lastLiveUserIndex + 1);
  }

  const liveOutputs = liveAfterLastUser.filter(isSubstantiveOutputRow);
  if (liveOutputs.length === 0) {
    return true;
  }

  const serverOutputs = serverAfterLastUser.filter(isSubstantiveOutputRow);
  if (serverOutputs.length === 0) {
    return false;
  }

  // Locate the last non-empty top-level assistant text row emitted after the
  // last prompt, so a multi-step turn whose earlier steps are already on disk
  // waits until the concluding reply has also landed.
  let lastLiveText: NormalizedMessage | null = null;
  let lastLiveTextIdx = -1;
  let lastLiveToolIdx = -1;
  for (let i = 0; i < liveAfterLastUser.length; i++) {
    const row = liveAfterLastUser[i];
    if (row.parentToolUseId) continue;
    if (isTopLevelAssistantTextRow(row) && compactText(row.content).length > 0) {
      lastLiveText = row;
      lastLiveTextIdx = i;
    } else if (row.kind === 'tool_use') {
      lastLiveToolIdx = i;
    }
  }

  const retriesExhausted = overlay.settleAttempts >= MAX_SETTLE_ATTEMPTS;
  const serverAssistantTexts = serverAfterLastUser.filter(
    (row) => !row.parentToolUseId && row.kind === 'text' && row.role === 'assistant' && compactText(row.content).length > 0,
  );

  if (lastLiveText) {
    if (serverAssistantTexts.length === 0) {
      // No assistant text persisted after the last prompt yet — never drop a
      // live reply on an empty server tail.
      return false;
    }

    if (hasStableEngineRowId(lastLiveText.id)) {
      if (serverAfterLastUser.some((row) => row.id === lastLiveText!.id)) {
        return true;
      }
      if (
        lastLiveText.providerRowKey
        && reconcileProviderRowText(lastLiveText, serverAfterLastUser).winner === 'server'
      ) {
        return true;
      }
      return retriesExhausted;
    }

    if (lastLiveText.providerRowKey) {
      if (reconcileProviderRowText(lastLiveText, serverAfterLastUser).winner === 'server') {
        return true;
      }
      return retriesExhausted;
    }

    // Unkeyed streamed segment (e.g. Antigravity ACP): verify the persisted
    // tail has reached the end of the concluding reply rather than an earlier
    // pre-tool preamble.
    if (lastLiveTextIdx > lastLiveToolIdx && lastLiveToolIdx >= 0) {
      const lastServerToolIdx = serverAfterLastUser.reduce(
        (acc, row, idx) => (!row.parentToolUseId && row.kind === 'tool_use' ? idx : acc),
        -1,
      );
      const lastServerTextIdx = serverAfterLastUser.reduce(
        (acc, row, idx) =>
          (!row.parentToolUseId && row.kind === 'text' && row.role === 'assistant' && compactText(row.content).length > 0
            ? idx
            : acc),
        -1,
      );
      if (lastServerToolIdx >= 0 && lastServerTextIdx < lastServerToolIdx) {
        return false;
      }
    }

    const liveCompact = compactText(lastLiveText.content);
    const serverCompact = serverAssistantTexts.map((row) => compactText(row.content)).join('');
    const tailLen = Math.min(24, liveCompact.length);
    const tailNeedle = liveCompact.slice(-tailLen);
    if (tailNeedle.length > 0 && serverCompact.includes(tailNeedle)) {
      return true;
    }

    // Once retries are exhausted and assistant text is on disk without
    // truncation, converge so formatting differences cannot strand an overlay.
    return retriesExhausted;
  }

  // Tool/thinking-only turn: check the latest substantive output if it has a
  // stable engine id.
  const lastLiveOutput = liveOutputs[liveOutputs.length - 1];
  if (lastLiveOutput && hasStableEngineRowId(lastLiveOutput.id)) {
    if (serverAfterLastUser.some((row) => row.id === lastLiveOutput.id)) {
      return true;
    }
    if (lastLiveOutput.kind === 'tool_use' && lastLiveOutput.toolId) {
      if (serverAfterLastUser.some((row) => row.kind === 'tool_use' && row.toolId === lastLiveOutput.toolId)) {
        return true;
      }
    }
    return retriesExhausted;
  }

  return true;
}

function isUnkeyedStreamRow(row: NormalizedMessage): boolean {
  return !row.providerRowKey && (isOpenStreamRow(row) || isStreamedTextPlaceholder(row));
}

function getLatestPersistedTurnRows(server: NormalizedMessage[]): NormalizedMessage[] {
  for (let i = server.length - 1; i >= 0; i--) {
    if (isTopLevelUserRow(server[i])) {
      return server.slice(i);
    }
  }
  return EMPTY;
}

/**
 * Reconciles an unkeyed streamed segment in `tail_append` degraded mode
 * against the newest persisted turn so a mid-run observer without a base
 * anchor does not show a duplicate reply while the engine waits silently.
 */
function reconcileTailAppendUnkeyedStream(
  row: NormalizedMessage,
  latestTurn: NormalizedMessage[],
): { verdict: 'retain' } | { verdict: 'retire' } | { verdict: 'supersede'; serverMessageId: string } {
  const liveBody = (row.content || '').trim();
  if (!liveBody || latestTurn.length === 0) {
    return { verdict: 'retain' };
  }
  if (isOpenStreamRow(row)) {
    // Only runtimes that emit `replacesStreamedText` / `startsStreamedText`
    // (Claude) allow retiring an open row from a persisted prefix; ACP streams
    // (Antigravity) must keep matching only the final row exactly so a prefix
    // or repeated sentence does not split the open stream.
    if (row.startsStreamedText) {
      // Only check trailing top-level assistant text rows after the last non-text row
      // (tool_use, tool_result, thinking, etc.) so a post-tool step whose opening prefix
      // matches an earlier pre-tool paragraph is not falsely retired.
      for (let i = latestTurn.length - 1; i >= 0; i -= 1) {
        const candidate = latestTurn[i];
        if (candidate.parentToolUseId || candidate.kind !== 'text' || candidate.role !== 'assistant') {
          break;
        }
        if (
          candidate.provider === row.provider
          && (candidate.content || '').trim().startsWith(liveBody)
        ) {
          return { verdict: 'retire' };
        }
      }
      return { verdict: 'retain' };
    }
    const last = latestTurn[latestTurn.length - 1];
    if (
      last
      && last.kind === 'text'
      && last.role === 'assistant'
      && last.provider === row.provider
      && (last.content || '').trim() === liveBody
    ) {
      return { verdict: 'retire' };
    }
    return { verdict: 'retain' };
  }
  const candidates = latestTurn.filter(
    (candidate) =>
      candidate.kind === 'text'
      && candidate.role === 'assistant'
      && candidate.provider === row.provider
      && Boolean(candidate.content),
  );
  if (candidates.some((candidate) => (candidate.content || '').trim() === liveBody)) {
    return { verdict: 'retire' };
  }
  for (const candidate of candidates) {
    const serverBody = (candidate.content || '').trim();
    if ((candidate.contentCompleteness ?? 'complete') === 'complete') {
      if (serverBody.startsWith(liveBody)) return { verdict: 'retire' };
    } else if (liveBody.startsWith(serverBody)) {
      return { verdict: 'supersede', serverMessageId: candidate.id };
    }
  }
  return { verdict: 'retain' };
}

/**
 * Tail-append merge used only in degraded paths (stale reconnects, mid-run
 * observers without `activeRunBaseRowId`, or spontaneous background reports).
 */
function mergeTailAppend(
  server: NormalizedMessage[],
  overlay: LiveTurnOverlay,
  hasMore = false,
): NormalizedMessage[] {
  const liveRows = overlay.rows;
  if (liveRows.length === 0) {
    return server;
  }
  if (server.length === 0) {
    return liveRows;
  }

  const serverIds = new Set(server.map((row) => row.id));
  const allServerTools = collectServerToolCalls(server);
  const hasUnpersistedOverlayUser = overlay.rows.some(
    (row) => isTopLevelUserRow(row) && !serverIds.has(row.id),
  );
  // Never match turn-scoped heuristics against an earlier persisted turn when
  // the overlay carries a live user prompt that has not reached disk yet.
  const latestTurnRows = hasUnpersistedOverlayUser ? EMPTY : getLatestPersistedTurnRows(server);
  const latestTurnTools = collectServerToolCalls(latestTurnRows);
  const claimedServerToolRowIds = new Set<string>();
  const serverSettledToolIds = new Set<string>();
  for (const row of server) {
    if (row.kind === 'tool_use' && row.toolId && row.toolResult !== undefined) {
      serverSettledToolIds.add(row.toolId);
    } else if (row.kind === 'tool_result' && row.toolId) {
      serverSettledToolIds.add(row.toolId);
    }
  }

  const serverRowsSupersededByRealtime = new Set<string>();
  const providerRowCache = new Map<string, ReturnType<typeof reconcileProviderRowText>>();
  const unkeyedVerdicts = new Map<string, ReturnType<typeof reconcileTailAppendUnkeyedStream>>();
  const reconcileKeyed = (row: NormalizedMessage) => {
    const cached = providerRowCache.get(row.id);
    if (cached) return cached;
    const result = reconcileProviderRowText(row, server);
    providerRowCache.set(row.id, result);
    return result;
  };

  for (const row of liveRows) {
    if (isUnkeyedStreamRow(row)) {
      const verdict = reconcileTailAppendUnkeyedStream(row, latestTurnRows);
      unkeyedVerdicts.set(row.id, verdict);
      if (verdict.verdict === 'supersede') {
        serverRowsSupersededByRealtime.add(verdict.serverMessageId);
      }
      continue;
    }
    if (row.providerRowKey && isTopLevelAssistantTextRow(row)) {
      const verdict = reconcileKeyed(row);
      if (verdict.winner === 'realtime' && verdict.serverMessageId) {
        serverRowsSupersededByRealtime.add(verdict.serverMessageId);
      }
    }
  }

  // Determine which user rows after `baseServerRowId` persist the overlay's
  // optimistic prompts. Only the same prompt's copy may retire a live row; an
  // engine-injected user row (task notification, attachment) is not a driver.
  let persistedPromptCopies = server;
  if (typeof overlay.baseServerRowId === 'string') {
    const baseIdx = server.findIndex((row) => row.id === overlay.baseServerRowId);
    persistedPromptCopies = baseIdx >= 0 ? server.slice(baseIdx + 1) : EMPTY;
  }

  const extra = liveRows.filter((row, index) => {
    if (serverIds.has(row.id)) {
      return false;
    }
    // An empty-session opening prompt (`baseServerRowId === null`) belongs
    // before every persisted row; once older pages scroll past index 0,
    // never splice it onto the tail of the latest page after a stale reconnect.
    if (
      index === 0
      && overlay.baseServerRowId === null
      && hasMore
      && isOptimisticPromptRow(row)
    ) {
      return false;
    }
    if (
      isOptimisticPromptRow(row)
      && persistedPromptCopies.some((candidate) => (
        isTopLevelUserRow(candidate) && isPersistedCopyOfUserPrompt(row, candidate)
      ))
    ) {
      return false;
    }
    if (row.kind === 'thinking' && isThinkingRowEchoOnServer(row, server)) {
      return false;
    }
    if (unkeyedVerdicts.get(row.id)?.verdict === 'retire') {
      return false;
    }
    if (row.kind === 'tool_use' && row.toolId) {
      if (claimExactServerToolCall(row, allServerTools, claimedServerToolRowIds)) {
        return false;
      }
      if (claimMatchingServerToolCall(row, latestTurnTools, claimedServerToolRowIds)) {
        return false;
      }
    }
    if (row.kind === 'tool_result' && row.toolId && serverSettledToolIds.has(row.toolId)) {
      return false;
    }
    if (row.providerRowKey && isTopLevelAssistantTextRow(row)) {
      if (reconcileKeyed(row).winner === 'server') {
        return false;
      }
    }
    return true;
  });

  const prunedServer = serverRowsSupersededByRealtime.size > 0
    ? server.filter((row) => !serverRowsSupersededByRealtime.has(row.id))
    : server;

  if (extra.length === 0) {
    return prunedServer;
  }
  return [...prunedServer, ...extra];
}

/**
 * Whether a live row hangs off one of the turn's calls rather than being a row
 * of the turn itself: a subagent's step names the call that spawned it, a
 * background task's event the call that launched the task.
 */
function isNestedOverlayRow(row: NormalizedMessage): boolean {
  return isSubagentStep(row) || row.kind === 'task_status';
}

/** A task's events fold in order, so a newer event of the same kind supersedes an older one. */
function taskEventKey(row: NormalizedMessage): string {
  return `${row.taskId ?? row.toolUseId ?? row.id}\u0000${row.event ?? ''}`;
}

/**
 * Bounds a live overlay by shedding its oldest droppable nested rows past
 * `MAX_LIVE_NESTED_ROWS`.
 *
 * The turn's own rows are never shed. In `full_turn` the overlay is the only
 * source that draws them — persisted rows after the anchor stay hidden until
 * the turn settles — so a dropped row vanished from the transcript, and a long
 * turn running workflows, whose agents stream thousands of steps and progress
 * events, lost its whole beginning. A task's newest event of each kind is kept
 * as well and does not count toward the cap: its card reads the task's state
 * from it, and many protected events can push the kept nested total past the
 * cap. Only droppable nested rows count, so the newest 500 of them survive and
 * every shed row has at least 500 newer nested rows after it.
 */
function shedNestedOverlayRows(rows: NormalizedMessage[]): NormalizedMessage[] {
  const newestTaskEvents = new Map<string, NormalizedMessage>();
  for (const row of rows) {
    if (row.kind === 'task_status') {
      newestTaskEvents.set(taskEventKey(row), row);
    }
  }
  const isProtectedTaskEvent = (row: NormalizedMessage) =>
    row.kind === 'task_status' && newestTaskEvents.get(taskEventKey(row)) === row;

  let excess = -MAX_LIVE_NESTED_ROWS;
  for (const row of rows) {
    if (isNestedOverlayRow(row) && !isProtectedTaskEvent(row)) {
      excess += 1;
    }
  }
  if (excess <= 0) {
    return rows;
  }

  return rows.filter((row) => {
    if (!isNestedOverlayRow(row) || isProtectedTaskEvent(row)) {
      return true;
    }
    if (excess <= 0) {
      return true;
    }
    excess -= 1;
    return false;
  });
}

function computeMerged(slot: SessionSlot): NormalizedMessage[] {
  const { serverMessages, liveOverlay, ephemeralNotices, hasMore, total } = slot;
  let core: NormalizedMessage[];

  if (!liveOverlay || liveOverlay.rows.length === 0) {
    core = serverMessages;
  } else {
    const cut = resolveFullTurnCut(serverMessages, liveOverlay, hasMore, total);
    if (cut.mode === 'full_turn') {
      let prefixEnd = cut.cutIdx + 1;
      let overlayStart = 0;

      // Seamless user-row handoff: once the server persists this turn's opening
      // user prompt at `cutIdx + 1`, let it take over immediately so the user
      // bubble gains its real id, attachment URLs and `transcriptAnchorId`,
      // while all assistant/tool output remains exclusively owned by the overlay.
      // For a mid-run observer / F5-refreshed tab whose overlay contains no
      // opening user row (most engines do not echo prompts over WS), keep the
      // persisted prompt visible in the prefix instead of hiding it mid-turn.
      const firstOverlayRow = liveOverlay.rows[0];
      const nextServerRow = serverMessages[prefixEnd];
      if (nextServerRow && isTopLevelUserRow(nextServerRow)) {
        if (
          firstOverlayRow
          && isTopLevelUserRow(firstOverlayRow)
          && isPersistedCopyOfUserPrompt(firstOverlayRow, nextServerRow)
        ) {
          prefixEnd += 1;
          overlayStart = 1;
        } else if (!firstOverlayRow || !isTopLevelUserRow(firstOverlayRow)) {
          prefixEnd += 1;
        }
      }

      const prefix = prefixEnd === 0 ? EMPTY : serverMessages.slice(0, prefixEnd);
      const overlayTail = overlayStart === 0 ? liveOverlay.rows : liveOverlay.rows.slice(overlayStart);

      if (prefix.length === 0) {
        core = overlayTail;
      } else if (overlayTail.length === 0) {
        core = prefix;
      } else {
        core = [...prefix, ...overlayTail];
      }
    } else {
      core = mergeTailAppend(serverMessages, liveOverlay, hasMore);
    }
  }

  if (ephemeralNotices.length === 0) {
    return core;
  }
  return core.length === 0 ? ephemeralNotices : [...core, ...ephemeralNotices];
}

function sameRowReferences(left: NormalizedMessage[], right: NormalizedMessage[]): boolean {
  if (left === right) return true;
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (!Object.is(left[i], right[i])) return false;
  }
  return true;
}

/**
 * Recompute slot.merged only when its zone inputs changed. Returns true when
 * the merged array identity actually changed (avoiding redundant renders when
 * a mid-turn server refresh only appended rows hidden behind a `full_turn`
 * overlay).
 */
function recomputeMergedIfNeeded(slot: SessionSlot): boolean {
  const overlayRowsRef = slot.liveOverlay?.rows ?? null;
  if (
    slot.serverMessages === slot._lastServerRef
    && slot.liveOverlay === slot._lastOverlayRef
    && overlayRowsRef === slot._lastOverlayRowsRef
    && slot.ephemeralNotices === slot._lastEphemeralRef
    && slot.hasMore === slot._lastHasMore
  ) {
    return false;
  }
  slot._lastServerRef = slot.serverMessages;
  slot._lastOverlayRef = slot.liveOverlay;
  slot._lastOverlayRowsRef = overlayRowsRef;
  slot._lastEphemeralRef = slot.ephemeralNotices;
  slot._lastHasMore = slot.hasMore;

  const nextMerged = computeMerged(slot);
  if (sameRowReferences(slot.merged, nextMerged)) {
    return false;
  }
  slot.merged = nextMerged;
  return true;
}

function olderPagePrecedesCachedHistory(
  olderMessages: NormalizedMessage[],
  cachedMessages: NormalizedMessage[],
): boolean {
  const olderNewest = olderMessages[olderMessages.length - 1];
  const cachedOldest = cachedMessages[0];
  if (!olderNewest || !cachedOldest) return true;

  const olderTime = readMessageTime(olderNewest);
  const cachedTime = readMessageTime(cachedOldest);
  return olderTime === null || cachedTime === null || olderTime <= cachedTime;
}

// ─── The store ───────────────────────────────────────────────────────────────

const SERVER_EVENT_ROUTES: Record<string, { flushesStream: boolean; action: ServerEventAction }> = {
  // Provider timeline rows.
  text: { flushesStream: true, action: 'append' },
  tool_result: { flushesStream: true, action: 'append' },
  error: { flushesStream: true, action: 'append' },
  interactive_prompt: { flushesStream: true, action: 'append' },
  task_notification: { flushesStream: true, action: 'append' },
  session_created: { flushesStream: true, action: 'append' },
  thinking: { flushesStream: true, action: 'thinking' },
  tool_use: { flushesStream: true, action: 'toolUse' },
  stream_delta: { flushesStream: false, action: 'streamDelta' },
  stream_end: { flushesStream: false, action: 'streamEnd' },
  complete: { flushesStream: true, action: 'complete' },
  // Control frames the gateway owns.
  history_truncated: { flushesStream: false, action: 'truncate' },
  protocol_error: { flushesStream: false, action: 'protocolError' },
  chat_subscribed: { flushesStream: false, action: 'ack' },
  status: { flushesStream: false, action: 'status' },
  permission_request: { flushesStream: false, action: 'permissionRequest' },
  permission_resolved: { flushesStream: false, action: 'permissionResolved' },
  permission_cancelled: { flushesStream: false, action: 'permissionCancelled' },
  approval_note_status: { flushesStream: false, action: 'none' },
  // Sidebar/global events — owned by useProjectsState.
  session_upserted: { flushesStream: false, action: 'none' },
  session_removed: { flushesStream: false, action: 'none' },
  // Owned by useScheduledJobs; a job-list signal, never a timeline row.
  scheduled_jobs_changed: { flushesStream: false, action: 'none' },
  loading_progress: { flushesStream: false, action: 'none' },
  // Owned by useQueuedMessageSync.
  queued_message_dispatched: { flushesStream: false, action: 'none' },
  // Owned by useScheduledMessages.
  scheduled_messages_changed: { flushesStream: false, action: 'none' },
  // Owned by useExecutionTasks; a task-list signal, never a timeline row.
  execution_tasks_changed: { flushesStream: false, action: 'none' },
  // Owned by useBotDetail / useBotMemory / useBotsList via BOTS_CHANGED_EVENT.
  bots_changed: { flushesStream: false, action: 'none' },
};

const UNKNOWN_EVENT_ROUTE: { flushesStream: boolean; action: ServerEventAction } = {
  flushesStream: true,
  action: 'append',
};

type ServerEventAction =
  | 'append'
  | 'thinking'
  | 'toolUse'
  | 'streamDelta'
  | 'streamEnd'
  | 'complete'
  | 'truncate'
  | 'protocolError'
  | 'ack'
  | 'status'
  | 'permissionRequest'
  | 'permissionResolved'
  | 'permissionCancelled'
  | 'none';

export type ServerEventDirective =
  | { effect: 'replay_request'; sessionId: string }
  | { effect: 'recover_stream'; sessionId: string; recoveryId: number }
  | {
      effect: 'chat_subscribed';
      sessionId: string;
      stale: boolean;
      isProcessing: boolean;
      pendingPermissions: unknown[] | null;
      approvalNoteStatuses?: ApprovalNoteStatus[];
      backgroundTasks?: ActiveBackgroundTask[];
    }
  | { effect: 'protocol_error'; sessionId: string; code: unknown; error: unknown }
  | { effect: 'complete'; sessionId: string | null; success: boolean; aborted: boolean }
  | {
      effect: 'status';
      sessionId: string | null;
      text: string | null;
      canInterrupt: boolean;
      tokenBudget: unknown;
      backgroundTasks?: ActiveBackgroundTask[];
      activityState?: { queued?: boolean; reporting?: boolean };
    }
  | {
      effect: 'permission_request';
      sessionId: string | null;
      requestId: string | null;
      toolName: string;
      input: unknown;
      context: unknown;
    }
  | { effect: 'permission_resolved'; sessionId: string | null; requestId: string | null }
  | { effect: 'permission_cancelled'; sessionId: string | null; requestId: string | null };

export type ApplyServerEventOptions = {
  /** Production receivers execute each directive before the next buffered event. */
  onDirective?: (directive: ServerEventDirective) => void;
  /** Where frames without a sessionId attach (the actively viewed session). */
  fallbackSessionId?: string | null;
  /**
   * Authoritative provider identity for rows the store synthesizes (the
   * streaming row, protocol-error rows).
   */
  provider?: LLMProvider;
};

export type SessionTimelineStoreOptions = {
  /** History-page transport; defaults to the authenticated HTTP transport. */
  fetchPage?: SessionPageFetcher;
  /**
   * Re-render signal for the active session. Called only when the changed
   * session is the active one; the React adapter passes its tick setter.
   */
  notify?: (sessionId: string) => void;
};

export class SessionTimelineStore {
  /** Live slots by session id. Session switch = pointer change, no clearing. */
  private readonly slots = new Map<string, SessionSlot>();
  private activeSessionId: string | null = null;
  private readonly fetchPage: SessionPageFetcher;
  private readonly notifyListener: (sessionId: string) => void;

  private readonly streamTimers = new Map<string, number>();
  private readonly accumulatedStreams = new Map<string, {
    content: string;
    provider: LLMProvider;
    providerRowKey?: string;
    startsStreamedText?: boolean;
  }>();
  private readonly resumeSeqs = new Map<string, number>();
  private readonly subscribeSentAt = new Map<string, number>();
  private readonly eventReplay = new SessionEventReplay();
  private stagedNotifications: Set<string> | null = null;
  private readonly replayBacklogs = new Map<string, { untilSeq: number; timer: ReturnType<typeof setTimeout> }>();

  constructor(options: SessionTimelineStoreOptions = {}) {
    this.fetchPage = options.fetchPage ?? requestSessionHistoryPage;
    this.notifyListener = options.notify ?? (() => undefined);
  }

  private notify(sessionId: string): void {
    if (this.replayBacklogs.has(sessionId)) {
      return;
    }
    if (this.stagedNotifications) {
      this.stagedNotifications.add(sessionId);
      return;
    }
    if (sessionId === this.activeSessionId) {
      this.notifyListener(sessionId);
    }
  }

  /** Points the active-session pointer; notify only fires for it afterwards. */
  setActiveSession(sessionId: string | null): void {
    this.activeSessionId = sessionId;
  }

  private getSlot(sessionId: string): SessionSlot {
    const slot = this.slots.get(sessionId);
    if (slot) {
      return slot;
    }
    const created = createEmptySlot();
    this.slots.set(sessionId, created);
    return created;
  }

  /**
   * Marks a freshly created session (from `POST /api/providers/sessions`) as
   * confirmed empty so its first turn safely claims `baseServerRowId: null`
   * without waiting for a redundant history fetch.
   */
  markEmptySession(sessionId: string): void {
    const slot = this.getSlot(sessionId);
    if (slot.serverMessages.length === 0) {
      slot.confirmedEmpty = true;
    }
  }

  /**
   * Returns the last persisted row id for `sessionId` (`null` for a confirmed
   * empty session, `undefined` when history is still loading or a previous
   * overlay has not yet settled), used to stamp `turnBaseRowId` on `chat.send`.
   */
  getServerTailId(sessionId: string): string | null | undefined {
    const slot = this.slots.get(sessionId);
    if (!slot) {
      return undefined;
    }
    if (slot.liveOverlay !== null) {
      return undefined;
    }
    if (slot.serverMessages.length > 0) {
      return slot.serverMessages[slot.serverMessages.length - 1].id;
    }
    if (slot.confirmedEmpty || slot.fetchedAt > 0) {
      return null;
    }
    return undefined;
  }

  /**
   * Returns the last surviving persisted row id before `anchorId` for
   * `chat.edit-send` (`null` when editing the first message, `undefined` when
   * `anchorId` is not in the loaded window).
   */
  getServerRowIdBeforeAnchor(sessionId: string, anchorId: string): string | null | undefined {
    const slot = this.slots.get(sessionId);
    if (!slot) return undefined;
    const cutIndex = slot.serverMessages.findIndex((row) => row.transcriptAnchorId === anchorId);
    if (cutIndex < 0) return undefined;
    return cutIndex === 0 ? null : slot.serverMessages[cutIndex - 1].id;
  }

  /** Whether this session holds a settling overlay waiting for history catch-up. */
  needsSettle(sessionId: string): boolean {
    const overlay = this.slots.get(sessionId)?.liveOverlay;
    return Boolean(overlay && (overlay.phase === 'settling' || (overlay.isBackgroundReport && !this.hasPendingBackgroundWork(sessionId))));
  }

  /** Reports whether the last `fetchFromServer` left a settling overlay awaiting a retry. */
  getPendingSettleRetry(sessionId: string): { needsRetry: boolean; attempts: number } {
    const slot = this.slots.get(sessionId);
    if (!slot?.lastSettleNeedsRetry || !slot.liveOverlay) {
      return { needsRetry: false, attempts: 0 };
    }
    return { needsRetry: true, attempts: slot.liveOverlay.settleAttempts };
  }

  private clearStreamBuffers(sessionId: string): void {
    const timer = this.streamTimers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.streamTimers.delete(sessionId);
    }
    this.accumulatedStreams.delete(sessionId);
  }

  private clearLiveOverlay(sessionId: string, slot: SessionSlot): void {
    this.clearStreamBuffers(sessionId);
    slot.liveOverlay = null;
    slot.lastSettleNeedsRetry = false;
  }

  private createLiveOverlay(
    slot: SessionSlot,
    opts: {
      ownership: LiveTurnOwnership;
      baseServerRowId: string | null | undefined;
      isBackgroundReport: boolean;
      rows?: NormalizedMessage[];
      runId?: string;
      /**
       * Set when the anchor came from the server's `chat_subscribed` ack: the
       * row it names was persisted before the turn began, whether or not this
       * page's own history fetch has landed yet.
       */
      anchorPersistedAtStart?: boolean;
    },
  ): LiveTurnOverlay {
    const ownership: LiveTurnOwnership =
      opts.ownership === 'full_turn' && opts.baseServerRowId === undefined
        ? 'tail_append'
        : opts.ownership;
    const anchorIndex = slot.serverMessages.findIndex((row) => row.id === opts.baseServerRowId);
    return {
      rows: opts.rows ?? EMPTY,
      ownership,
      baseServerRowId: opts.baseServerRowId,
      hadServerHistoryAtStart: opts.anchorPersistedAtStart === true || slot.serverMessages.length > 0,
      ...(anchorIndex >= 0 ? {
        baseServerTimestamp: slot.serverMessages[anchorIndex].timestamp,
        baseServerTotal: slot.total - (slot.serverMessages.length - 1 - anchorIndex),
      } : {}),
      phase: 'running',
      settleAttempts: 0,
      isBackgroundReport: opts.isBackgroundReport,
      streamingPlaceholderId: null,
      ...(opts.runId ? { runId: opts.runId } : {}),
      startedAt: Date.now(),
    };
  }

  /**
   * Ensures `slot.liveOverlay` exists for an incoming live engine frame.
   * Uses `activeRunContext` from `chat_subscribed` when available so a mid-run
   * observer tab with complete replay claims `full_turn` ownership cleanly.
   */
  private ensureLiveOverlayForEngineFrame(sessionId: string, slot: SessionSlot): LiveTurnOverlay {
    if (slot.liveOverlay) {
      if (slot.liveOverlay.phase === 'settling') {
        // A spontaneous background report or a new detached turn arrived before
        // the previous turn settled. Try settling the finished turn first; if
        // history has not caught up yet, continue the same unpersisted window
        // back in `running` phase so nothing flashes away or duplicates.
        this.trySettleLiveOverlay(sessionId, slot, false);
        if (slot.liveOverlay) {
          slot.liveOverlay = {
            ...slot.liveOverlay,
            phase: 'running',
            completeOutcome: undefined,
            settleAttempts: 0,
            isBackgroundReport: !slot.serverReportedProcessing && this.hasPendingBackgroundWork(sessionId),
          };
          return slot.liveOverlay;
        }
      } else {
        return slot.liveOverlay;
      }
    }

    const ctx = slot.activeRunContext;
    if (ctx && ctx.replayCompleteForCurrentRun && ctx.baseRowId !== undefined) {
      slot.liveOverlay = this.createLiveOverlay(slot, {
        ownership: 'full_turn',
        baseServerRowId: ctx.baseRowId,
        isBackgroundReport: false,
        runId: ctx.runId,
        // A refreshed tab's ack and replay routinely beat its history fetch.
        // Judging by the still-empty slot would make a turn longer than one
        // page fall back to `tail_append` once the page lands, drawing the
        // replayed turn a second time beneath its persisted rows.
        anchorPersistedAtStart: typeof ctx.baseRowId === 'string',
      });
      return slot.liveOverlay;
    }

    const isBackgroundReport = !slot.serverReportedProcessing && this.hasPendingBackgroundWork(sessionId);
    const serverTailId = slot.serverMessages.length > 0
      ? slot.serverMessages[slot.serverMessages.length - 1].id
      : undefined;
    slot.liveOverlay = this.createLiveOverlay(slot, {
      ownership: 'tail_append',
      baseServerRowId: serverTailId,
      isBackgroundReport,
      runId: ctx?.runId,
    });
    return slot.liveOverlay;
  }

  private commitOverlayRows(slot: SessionSlot, overlay: LiveTurnOverlay, rows: NormalizedMessage[]): void {
    slot.liveOverlay = {
      ...overlay,
      rows: shedNestedOverlayRows(rows),
    };
  }

  /**
   * Starts (or joins) an interactive turn with a local optimistic user message.
   * Consumer: `useChatSessionState.addMessage` for user prompts and
   * `appendRealtime` when given a `local_*` user prompt row.
   */
  beginOptimisticTurn(
    sessionId: string,
    msg: NormalizedMessage,
    options: { anchorUnknown?: boolean; useActiveRunContext?: boolean } = {},
  ): void {
    if (typeof msg.id !== 'string' || msg.id.length === 0) {
      return;
    }
    const slot = this.getSlot(sessionId);
    const message: NormalizedMessage = msg.sessionId === sessionId ? msg : { ...msg, sessionId };
    slot.serverReportedProcessing = true;

    // If a previous turn is still settling — or even still `running` after a
    // missed `complete` while the server already persisted that turn — try to
    // hand it off cleanly before opening the next turn's overlay.
    if (slot.liveOverlay) {
      if (slot.liveOverlay.phase === 'settling') {
        this.trySettleLiveOverlay(sessionId, slot, false);
      } else if (!slot.liveOverlay.isBackgroundReport && slot.liveOverlay.rows.some(isTopLevelUserRow)) {
        const prior = resolveServerTurnRows(slot.serverMessages, slot.liveOverlay, slot.hasMore, slot.total);
        if (isSuccessfulTurnPersisted(slot.liveOverlay, prior.rows, prior.anchorScrolledOut)) {
          this.clearLiveOverlay(sessionId, slot);
        }
      }
    }

    if (!slot.liveOverlay) {
      // Server-replayed `local_*` prompts (e.g. `local_exec_*`, `local_voice_*`)
      // belong to `activeRunContext` when complete replay metadata is available,
      // matching `ensureLiveOverlayForEngineFrame` regardless of whether history
      // or replay lands first.
      const ctx = options.useActiveRunContext ? slot.activeRunContext : null;
      if (ctx && ctx.replayCompleteForCurrentRun && ctx.baseRowId !== undefined) {
        slot.liveOverlay = this.createLiveOverlay(slot, {
          ownership: 'full_turn',
          baseServerRowId: ctx.baseRowId,
          isBackgroundReport: false,
          runId: ctx.runId,
          anchorPersistedAtStart: typeof ctx.baseRowId === 'string',
          rows: [message],
        });
      } else {
        const historyLoading = slot.status === 'loading' && slot.fetchedAt === 0 && !slot.confirmedEmpty;
        const baseServerRowId = slot.serverMessages.length > 0
          ? slot.serverMessages[slot.serverMessages.length - 1].id
          : (options.anchorUnknown || historyLoading ? undefined : null);
        slot.liveOverlay = this.createLiveOverlay(slot, {
          ownership: baseServerRowId === undefined ? 'tail_append' : 'full_turn',
          baseServerRowId,
          isBackgroundReport: false,
          rows: [message],
        });
      }
    } else if (slot.liveOverlay.phase === 'settling') {
      // Back-to-back send while the prior turn has not landed on disk yet:
      // keep the same baseServerRowId and extend the overlay continuously so
      // both turns remain visible without flashing or duplicating until the
      // newer turn settles.
      slot.liveOverlay = {
        ...slot.liveOverlay,
        phase: 'running',
        completeOutcome: undefined,
        settleAttempts: 0,
        isBackgroundReport: false,
        startedAt: Date.now(),
        rows: [...slot.liveOverlay.rows, message],
      };
    } else if (slot.liveOverlay.isBackgroundReport) {
      // User sent a new foreground turn while a background report overlay was
      // active (e.g. Claude held process). Keep both in order without dropping
      // the report rows.
      slot.liveOverlay = {
        ...slot.liveOverlay,
        isBackgroundReport: false,
        startedAt: Date.now(),
        rows: [...slot.liveOverlay.rows, message],
      };
    } else {
      // Queued message echo (`queued_message_dispatched`) may arrive slightly
      // after the first live frames of the run. Prepend if no user prompt is
      // present yet and never overwrite `baseServerRowId`.
      const hasUserRow = slot.liveOverlay.rows.some(isTopLevelUserRow);
      if (!hasUserRow) {
        slot.liveOverlay = {
          ...slot.liveOverlay,
          rows: [message, ...slot.liveOverlay.rows],
        };
      } else if (!slot.liveOverlay.rows.some((row) => row.id === message.id)) {
        slot.liveOverlay = {
          ...slot.liveOverlay,
          rows: [...slot.liveOverlay.rows, message],
        };
      }
    }

    slot.lastSettleNeedsRetry = false;
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  /**
   * Appends (or replaces by id) a never-persisted local notice/error in Zone 3.
   * Never creates a `liveOverlay` and never participates in turn handoff.
   */
  appendEphemeralNotice(sessionId: string, msg: NormalizedMessage): void {
    if (typeof msg.id !== 'string' || msg.id.length === 0) {
      return;
    }
    const slot = this.getSlot(sessionId);
    const message: NormalizedMessage = msg.sessionId === sessionId ? msg : { ...msg, sessionId };
    const existingIdx = slot.ephemeralNotices.findIndex((row) => row.id === message.id);
    let next: NormalizedMessage[];
    if (existingIdx >= 0) {
      next = [...slot.ephemeralNotices];
      next[existingIdx] = message;
    } else {
      next = [...slot.ephemeralNotices, message];
      if (next.length > MAX_EPHEMERAL_NOTICES) {
        next = next.slice(-MAX_EPHEMERAL_NOTICES);
      }
    }
    slot.ephemeralNotices = next;
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  /** Removes one Zone 3 ephemeral notice by id. */
  clearEphemeralNotice(sessionId: string, id: string): void {
    const slot = this.slots.get(sessionId);
    if (!slot || !slot.ephemeralNotices.some((row) => row.id === id)) {
      return;
    }
    const next = slot.ephemeralNotices.filter((row) => row.id !== id);
    slot.ephemeralNotices = next.length > 0 ? next : EMPTY;
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  /**
   * Attempts atomic turn handoff once `slot.serverMessages` has been updated.
   * Returns whether the overlay changed/cleared and whether the caller should
   * schedule a bounded retry refresh.
   */
  private trySettleLiveOverlay(
    sessionId: string,
    slot: SessionSlot,
    fromServerRefresh: boolean,
  ): { settled: boolean; needsRetry: boolean; attempts: number } {
    const overlay = slot.liveOverlay;
    if (!overlay) {
      return { settled: false, needsRetry: false, attempts: 0 };
    }

    // Spontaneous background report (no `complete` frame): settle once
    // background work finishes and history has been refreshed. If the report
    // emitted top-level substantive output (e.g. Codex/Claude follow-up reply),
    // verify disk catch-up with bounded retries so it never flashes away; if
    // it only emitted subagent steps (`parentToolUseId`, e.g. ZCode resumed
    // cards updating in place), settle immediately once refreshed.
    if (overlay.isBackgroundReport && overlay.phase === 'running') {
      if (this.hasPendingBackgroundWork(sessionId) || !fromServerRefresh) {
        return { settled: false, needsRetry: false, attempts: overlay.settleAttempts };
      }
      const resolved = resolveServerTurnRows(slot.serverMessages, overlay, slot.hasMore, slot.total);
      const hasTopLevelOutput = overlay.rows.some(isSubstantiveOutputRow);
      const ready = hasTopLevelOutput
        ? isSuccessfulTurnPersisted(overlay, resolved.rows, resolved.anchorScrolledOut)
        : !hasTruncatedPersistedLag(overlay.rows, resolved.rows);
      if (!ready) {
        if (overlay.settleAttempts < MAX_SETTLE_ATTEMPTS) {
          slot.liveOverlay = { ...overlay, settleAttempts: overlay.settleAttempts + 1 };
          slot.lastSettleNeedsRetry = true;
          return { settled: false, needsRetry: true, attempts: slot.liveOverlay.settleAttempts };
        }
        slot.lastSettleNeedsRetry = false;
        return { settled: false, needsRetry: false, attempts: overlay.settleAttempts };
      }
      this.clearLiveOverlay(sessionId, slot);
      return { settled: true, needsRetry: false, attempts: 0 };
    }

    // Running foreground turn:
    if (overlay.phase === 'running') {
      // `full_turn` never drops rows piece-by-piece mid-run.
      if (overlay.ownership === 'full_turn') {
        return { settled: false, needsRetry: false, attempts: 0 };
      }
      // `tail_append` (degraded path): drop rows already owned by persisted
      // history (exact id, exact/turn-scoped tool call, keyed complete row, or
      // unkeyed ACP stream retired by the latest turn's final row) so memory
      // stays bounded and any retired open stream drops its buffer cleanly.
      if (fromServerRefresh && slot.serverMessages.length > 0) {
        const serverIds = new Set(slot.serverMessages.map((row) => row.id));
        const allServerTools = collectServerToolCalls(slot.serverMessages);
        const hasUnpersistedOverlayUser = overlay.rows.some(
          (row) => isTopLevelUserRow(row) && !serverIds.has(row.id),
        );
        const latestTurnRows = hasUnpersistedOverlayUser
          ? EMPTY
          : getLatestPersistedTurnRows(slot.serverMessages);
        const latestTurnTools = collectServerToolCalls(latestTurnRows);
        const claimedTools = new Set<string>();
        const remaining = overlay.rows.filter((row) => {
          if (serverIds.has(row.id)) return false;
          if (row.kind === 'tool_use' && row.toolId) {
            if (claimExactServerToolCall(row, allServerTools, claimedTools)) return false;
            if (claimMatchingServerToolCall(row, latestTurnTools, claimedTools)) return false;
          }
          if (isUnkeyedStreamRow(row)) {
            return reconcileTailAppendUnkeyedStream(row, latestTurnRows).verdict !== 'retire';
          }
          if (row.providerRowKey && !isOpenStreamRow(row) && isTopLevelAssistantTextRow(row)) {
            return reconcileProviderRowText(row, slot.serverMessages).winner !== 'server';
          }
          return true;
        });

        const streamId = `__streaming_${sessionId}`;
        if (
          overlay.rows.some((row) => row.id === streamId)
          && !remaining.some((row) => row.id === streamId)
        ) {
          this.clearStreamBuffers(sessionId);
        }

        const retainedToolIds = new Set(
          remaining.filter((row) => row.kind === 'tool_use' && row.toolId).map((row) => row.toolId as string),
        );
        const pruned = remaining.filter((row) => (
          isSyntheticFinalizedRow(row) ? Boolean(row.toolId && retainedToolIds.has(row.toolId)) : true
        ));

        if (pruned.length === 0) {
          this.clearLiveOverlay(sessionId, slot);
          return { settled: true, needsRetry: false, attempts: 0 };
        }
        if (pruned.length !== overlay.rows.length) {
          const placeholderStillPresent = Boolean(
            overlay.streamingPlaceholderId && pruned.some((row) => row.id === overlay.streamingPlaceholderId),
          );
          slot.liveOverlay = {
            ...overlay,
            rows: pruned,
            streamingPlaceholderId: placeholderStillPresent ? overlay.streamingPlaceholderId : null,
          };
          return { settled: true, needsRetry: false, attempts: 0 };
        }
      }
      return { settled: false, needsRetry: false, attempts: 0 };
    }

    // Settling turn (`complete` received):
    const outcome = overlay.completeOutcome ?? { success: true, aborted: false };
    const resolved = resolveServerTurnRows(slot.serverMessages, overlay, slot.hasMore, slot.total);
    const serverTurnRows = resolved.rows;

    if (!outcome.success || outcome.aborted) {
      if (serverTurnRows.length > 0 && !hasTruncatedPersistedLag(overlay.rows, serverTurnRows)) {
        // Preserve unpersisted terminal error cards in Zone 3 so the user
        // still sees why the run failed or aborted.
        const serverHasError = serverTurnRows.some((row) => row.kind === 'error');
        if (!serverHasError) {
          const liveErrors = overlay.rows.filter((row) => !row.parentToolUseId && row.kind === 'error');
          if (liveErrors.length > 0) {
            const nextNotices = [...slot.ephemeralNotices];
            for (const errRow of liveErrors) {
              if (!nextNotices.some((n) => n.id === errRow.id)) {
                nextNotices.push(errRow);
              }
            }
            slot.ephemeralNotices = nextNotices.slice(-MAX_EPHEMERAL_NOTICES);
          }
        }
        this.clearLiveOverlay(sessionId, slot);
        return { settled: true, needsRetry: false, attempts: 0 };
      }

      if (fromServerRefresh) {
        if (overlay.settleAttempts < MAX_SETTLE_ATTEMPTS) {
          slot.liveOverlay = { ...overlay, settleAttempts: overlay.settleAttempts + 1 };
          slot.lastSettleNeedsRetry = true;
          return { settled: false, needsRetry: true, attempts: slot.liveOverlay.settleAttempts };
        }
        slot.lastSettleNeedsRetry = false;
        // Retries exhausted with nothing persisted on disk: migrate error-only
        // overlays into Zone 3 and clear; if a user prompt was shown with no
        // disk record, retain the overlay until the next send or reload.
        const hasUser = overlay.rows.some(isTopLevelUserRow);
        const liveErrors = overlay.rows.filter((row) => !row.parentToolUseId && row.kind === 'error');
        if (!hasUser && liveErrors.length > 0) {
          const nextNotices = [...slot.ephemeralNotices];
          for (const errRow of liveErrors) {
            if (!nextNotices.some((n) => n.id === errRow.id)) {
              nextNotices.push(errRow);
            }
          }
          slot.ephemeralNotices = nextNotices.slice(-MAX_EPHEMERAL_NOTICES);
          this.clearLiveOverlay(sessionId, slot);
          return { settled: true, needsRetry: false, attempts: 0 };
        }
      }
      return { settled: false, needsRetry: false, attempts: overlay.settleAttempts };
    }

    // Successful turn handoff:
    if (isSuccessfulTurnPersisted(overlay, serverTurnRows, resolved.anchorScrolledOut)) {
      this.clearLiveOverlay(sessionId, slot);
      return { settled: true, needsRetry: false, attempts: 0 };
    }

    if (fromServerRefresh && overlay.settleAttempts < MAX_SETTLE_ATTEMPTS) {
      slot.liveOverlay = { ...overlay, settleAttempts: overlay.settleAttempts + 1 };
      slot.lastSettleNeedsRetry = true;
      return { settled: false, needsRetry: true, attempts: slot.liveOverlay.settleAttempts };
    }

    slot.lastSettleNeedsRetry = false;
    return { settled: false, needsRetry: false, attempts: overlay.settleAttempts };
  }

  /**
   * The one entry point for server frames. Applies the frame's timeline state
   * and returns the side effects the handler owes the rest of the app.
   */
  applyServerEvent(
    msg: ServerEvent,
    options: ApplyServerEventOptions = {},
  ): ServerEventDirective | null {
    const sid = readFrameSessionId(msg) || options.fallbackSessionId || null;
    if (sid && isChatSubscribedEvent(msg)) this.endReplayBacklog(sid);
    try {
      return this.receiveServerEvent(msg, options, sid);
    } finally {
      if (sid) {
        if (isChatSubscribedEvent(msg)) {
          this.beginReplayBacklog(sid, msg);
        } else if (this.replayBacklogs.has(sid) && this.getResumeSeq(sid) >= this.replayBacklogs.get(sid)!.untilSeq) {
          this.endReplayBacklog(sid);
        }
      }
    }
  }

  private beginReplayBacklog(sessionId: string, ack: ChatSubscribedEvent): void {
    if (!ack.isProcessing || ack.stale || this.getResumeSeq(sessionId) >= ack.lastSeq) {
      return;
    }
    const timer = setTimeout(() => this.endReplayBacklog(sessionId), REPLAY_BACKLOG_TIMEOUT_MS);
    this.replayBacklogs.set(sessionId, { untilSeq: ack.lastSeq, timer });
  }

  private endReplayBacklog(sessionId: string): void {
    const backlog = this.replayBacklogs.get(sessionId);
    if (!backlog) return;
    clearTimeout(backlog.timer);
    this.replayBacklogs.delete(sessionId);
    if (this.slots.has(sessionId)) this.notify(sessionId);
  }

  private receiveServerEvent(
    msg: ServerEvent,
    options: ApplyServerEventOptions,
    sid: string | null,
  ): ServerEventDirective | null {
    let first: ServerEventDirective | null = null;
    const emit = (directive: ServerEventDirective | null) => {
      if (!directive) return;
      first ??= directive;
      options.onDirective?.(directive);
    };
    const apply = (event: ServerEvent) => this.stageEventState(event, options, emit);
    if (sid) {
      try {
        if (this.eventReplay.receive(sid, msg, {
          apply,
          replay: () => emit({ effect: 'replay_request', sessionId: sid }),
          recover: (recoveryId) => emit({ effect: 'recover_stream', sessionId: sid, recoveryId }),
          resetStream: () => this.closeTransportStream(sid),
        })) return first;
      } catch (error) {
        console.error(`[SessionStore] event processing failed for ${sid}:`, error);
        throw error;
      }
    }
    apply(msg)();
    return first;
  }

  private stageEventState(
    msg: ServerEvent,
    options: ApplyServerEventOptions,
    emit: (directive: ServerEventDirective | null) => void,
  ): () => void {
    const previous = this.stagedNotifications;
    const notifications = new Set<string>();
    this.stagedNotifications = notifications;
    let directive: ServerEventDirective | null;
    try {
      directive = this.applyEventState(msg, options);
    } finally {
      this.stagedNotifications = previous;
    }
    return () => {
      try {
        for (const sessionId of notifications) this.notify(sessionId);
      } finally {
        emit(directive);
      }
    };
  }

  /** Recovery retry callbacks use this to avoid reviving an obsolete request. */
  isEventRecoveryCurrent(sessionId: string, recoveryId: number): boolean {
    return this.eventReplay.recovery(sessionId, recoveryId);
  }

  /** A local error card explains why later events are waiting; it is not engine history. */
  setEventRecoveryError(sessionId: string, content: string | null, provider?: LLMProvider): void {
    const id = `__replay_recovery_error_${sessionId}`;
    if (content !== null) {
      const slot = this.slots.get(sessionId);
      const resolvedProvider =
        slot?.liveOverlay?.rows.at(-1)?.provider
        ?? slot?.serverMessages.at(-1)?.provider
        ?? provider
        ?? 'claude';
      this.appendEphemeralNotice(sessionId, {
        id,
        sessionId,
        provider: resolvedProvider,
        timestamp: new Date().toISOString(),
        kind: 'error',
        content,
      });
      return;
    }
    this.clearEphemeralNotice(sessionId, id);
  }

  /** A new socket must establish its epoch through a fresh subscription ack. */
  beginConnection(): void { this.eventReplay.beginConnection(); }

  /** The chat subscription carries the namespace of its proven replay cursor. */
  getStreamEpoch(sessionId: string): string | undefined { return this.eventReplay.epoch(sessionId); }

  /** Shared by initial subscription, reconnect and gap recovery. */
  getSubscriptionCursor(sessionId: string) {
    this.subscribeSentAt.set(sessionId, Date.now());
    const streamEpoch = this.getStreamEpoch(sessionId);
    const lastSeq = this.getResumeSeq(sessionId);
    return {
      sessionId,
      lastSeq,
      ...(streamEpoch ? { streamEpoch } : {}),
      ...(!streamEpoch && lastSeq === 0 ? { replayScope: 'current_run' as const } : {}),
    };
  }

  /** Reconnect subscribes cached background conversations as well as the visible one. */
  getKnownSessionIds(): string[] { return [...new Set([...this.slots.keys(), ...this.eventReplay.sessionIds()])]; }

  private closeTransportStream(sessionId: string): void {
    this.flushStream(sessionId);
    this.finalizeStreaming(sessionId);
    const slot = this.slots.get(sessionId);
    if (slot?.liveOverlay) {
      // A transport gap or epoch change means frames may have been missed, so
      // this overlay can no longer claim exclusive `full_turn` ownership over
      // the persisted transcript. Downgrade to `tail_append` until settle.
      slot.liveOverlay = {
        ...slot.liveOverlay,
        ownership: 'tail_append',
        streamingPlaceholderId: null,
      };
      if (recomputeMergedIfNeeded(slot)) {
        this.notify(sessionId);
      }
    }
    this.clearStreamBuffers(sessionId);
  }

  /** Restores an unreplayable gap from history before advancing its baseline. */
  async recoverEventStream(sessionId: string, recoveryId: number, options: ApplyServerEventOptions = {}): Promise<void> {
    if (!this.eventReplay.recovery(sessionId, recoveryId)) return;
    const result = await this.refreshLatestFromServer(sessionId);
    if (!this.eventReplay.recovery(sessionId, recoveryId)) return;
    if (!result.applied) {
      this.eventReplay.failRecovery(sessionId, recoveryId);
      throw new Error(`History recovery failed for ${sessionId}`);
    }
    this.setEventRecoveryError(sessionId, null);
    this.eventReplay.finishRecovery(
      sessionId,
      recoveryId,
      (event) => this.stageEventState(event, options, (directive) => { if (directive) options.onDirective?.(directive); }),
      () => options.onDirective?.({ effect: 'replay_request', sessionId }),
    );
    this.endReplayBacklog(sessionId);
  }

  private applyEventState(msg: ServerEvent, options: ApplyServerEventOptions): ServerEventDirective | null {
    const sid = readFrameSessionId(msg) || options.fallbackSessionId || null;
    const provider = isNormalizedMessageEvent(msg) ? msg.provider ?? options.provider ?? 'claude' : options.provider ?? 'claude';

    const frameSeq = readFrameSeq(msg);
    if (sid && frameSeq !== null && !('streamEpoch' in msg)) {
      this.noteSeq(sid, frameSeq);
    }

    const route = SERVER_EVENT_ROUTES[msg.kind] ?? UNKNOWN_EVENT_ROUTE;
    const message = isNormalizedMessageEvent(msg) ? msg : null;
    if (sid && !isSubagentStep(message) && message?.replacesStreamedText) {
      this.discardStreaming(sid);
    } else if (sid && route.flushesStream && !isSubagentStep(message)) {
      this.flushStream(sid);
    }

    switch (route.action) {
      case 'none':
        return null;

      case 'truncate': {
        if (sid && message && typeof message.anchorId === 'string') {
          this.truncateAt(sid, message.anchorId);
        }
        return null;
      }

      case 'protocolError': {
        if (!sid || !isProtocolErrorEvent(msg)) return null;
        // If an edit-send was rejected before truncation, drop the lone
        // unaccepted replacement echo so it does not linger at the tail.
        const slot = this.slots.get(sid);
        if (slot) {
          if (
            msg.code !== 'NO_SUCH_TASK'
            && msg.code !== 'TASK_ID_REQUIRED'
            && msg.code !== 'TASK_STOP_FAILED'
            && msg.code !== 'ABORT_FAILED'
            && msg.code !== 'RUN_IN_PROGRESS'
          ) {
            slot.serverReportedProcessing = false;
          }
          if (
            slot.liveOverlay
            && slot.liveOverlay.rows.length === 1
            && slot.liveOverlay.rows[0].replacesAnchorId
            && (
              msg.code === 'ANCHOR_NOT_FOUND'
              || msg.code === 'ANCHOR_LOOKUP_FAILED'
              || msg.code === 'EDIT_REWIND_FAILED'
              || msg.code === 'EDIT_NOT_SUPPORTED'
            )
          ) {
            this.clearLiveOverlay(sid, slot);
          }
        }
        this.appendEphemeralNotice(sid, {
          id: `protocol_error_${Date.now()}`,
          sessionId: sid,
          timestamp: new Date().toISOString(),
          provider,
          kind: 'error',
          content: String(msg.error || 'Request failed'),
        });
        return { effect: 'protocol_error', sessionId: sid, code: msg.code, error: msg.error };
      }

      case 'ack': {
        if (!sid || !isChatSubscribedEvent(msg)) return null;
        if (!('streamEpoch' in msg) && msg.lastSeq > 0) {
          this.noteSeq(sid, msg.lastSeq);
        }
        const slot = this.getSlot(sid);
        slot.serverReportedProcessing = msg.isProcessing;
        if (msg.isProcessing) {
          slot.activeRunContext = {
            runId: msg.activeRunId,
            baseRowId: msg.activeRunBaseRowId,
            replayCompleteForCurrentRun: !msg.stale && msg.replayCompleteForCurrentRun === true,
          };
          // If a mid-run observer tab already has an overlay or received
          // complete replay metadata, reconcile ownership now.
          if (slot.liveOverlay && msg.stale) {
            slot.liveOverlay = { ...slot.liveOverlay, ownership: 'tail_append' };
            recomputeMergedIfNeeded(slot);
            this.notify(sid);
          }
        } else {
          slot.activeRunContext = null;
          // If this tab still held a running overlay from before a disconnect
          // and the server says the run is already idle, transition it to
          // `settling` so the refresh that follows can hand off cleanly. Guard
          // against a racing idle ack emitted for a subscribe sent *before* a
          // brand-new turn started locally.
          const sentAt = this.subscribeSentAt.get(sid);
          const ackDescribesOverlay =
            sentAt === undefined
            || msg.stale
            || (slot.liveOverlay !== null && slot.liveOverlay.startedAt <= sentAt);
          if (
            ackDescribesOverlay
            && slot.liveOverlay
            && slot.liveOverlay.phase === 'running'
            && !slot.liveOverlay.isBackgroundReport
          ) {
            slot.liveOverlay = {
              ...slot.liveOverlay,
              phase: 'settling',
              completeOutcome: { success: true, aborted: false },
              settleAttempts: 0,
            };
          }
        }

        const ackBgTasks = Array.isArray(msg.backgroundTasks) ? msg.backgroundTasks : undefined;
        if (ackBgTasks) {
          this.setBackgroundState(sid, ackBgTasks, msg.backgroundWorkPending, msg.backgroundCanInterrupt, msg.backgroundWorkQueuesInput);
        }
        return {
          effect: 'chat_subscribed',
          sessionId: sid,
          stale: !('streamEpoch' in msg) && msg.stale,
          isProcessing: msg.isProcessing,
          pendingPermissions: Array.isArray(msg.pendingPermissions)
            ? msg.pendingPermissions
            : null,
          approvalNoteStatuses: Array.isArray(msg.approvalNoteStatuses)
            ? msg.approvalNoteStatuses
            : undefined,
          backgroundTasks: ackBgTasks,
        };
      }

      case 'streamDelta': {
        const text = message?.content || '';
        if (!text || !sid || !message) return null;
        this.appendStreamDelta(sid, message, provider);
        return null;
      }

      case 'streamEnd': {
        if (!sid) return null;
        this.flushStream(sid);
        this.finalizeStreaming(sid);
        return null;
      }

      case 'thinking': {
        if (!sid) return null;
        this.upsertThinkingDelta(sid, msg as NormalizedMessage);
        return null;
      }

      case 'toolUse': {
        if (!sid) return null;
        this.upsertToolUse(sid, msg as NormalizedMessage);
        return null;
      }

      case 'complete': {
        const success = message?.success !== false;
        const aborted = message?.aborted === true;
        if (sid) {
          this.finalizeRunningTools(sid);
          const slot = this.getSlot(sid);
          slot.serverReportedProcessing = false;
          slot.activeRunContext = null;
          if (slot.liveOverlay) {
            slot.liveOverlay = {
              ...slot.liveOverlay,
              phase: 'settling',
              completeOutcome: { success, aborted },
              settleAttempts: 0,
              isBackgroundReport: false,
            };
            recomputeMergedIfNeeded(slot);
            this.notify(sid);
          }
        }
        return {
          effect: 'complete',
          sessionId: sid,
          success,
          aborted,
        };
      }

      case 'status': {
        const statusBgTasks = Array.isArray(message?.backgroundTasks) ? message.backgroundTasks : undefined;
        if (sid && statusBgTasks) {
          this.setBackgroundState(sid, statusBgTasks, message?.backgroundWorkPending, message?.canInterrupt, message?.backgroundWorkQueuesInput);
        }
        return {
          effect: 'status',
          sessionId: sid,
          text: message?.text || null,
          canInterrupt: message?.canInterrupt !== false,
          tokenBudget: message?.tokenBudget,
          backgroundTasks: statusBgTasks,
          activityState: message?.activityState,
        };
      }

      case 'permissionRequest':
        return {
          effect: 'permission_request',
          sessionId: sid,
          requestId: message?.requestId || null,
          toolName: message?.toolName || 'UnknownTool',
          input: message?.input,
          context: message?.context,
        };

      case 'permissionResolved':
      case 'permissionCancelled':
        return {
          effect: route.action === 'permissionResolved' ? 'permission_resolved' : 'permission_cancelled',
          sessionId: sid,
          requestId: message?.requestId || null,
        };

      case 'append':
      default:
        if (sid) {
          this.appendRealtime(sid, msg as NormalizedMessage);
        }
        return null;
    }
  }

  /**
   * Fetch one history page from the provider sessions endpoint and apply it
   * as the slot's whole server view (initial load, search jump, load-all).
   */
  async fetchFromServer(
    sessionId: string,
    opts: {
      limit?: number | null;
      offset?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ): Promise<SessionSlot | null> {
    const slot = this.getSlot(sessionId);
    slot.status = 'loading';
    this.notify(sessionId);

    return enqueueHistoryMutation(slot, async () => {
      const { canRequest = () => true, ...requestOptions } = opts;
      if (!canRequest()) {
        slot.status = 'idle';
        this.notify(sessionId);
        return null;
      }

      try {
        const data = await this.fetchPage(sessionId, requestOptions);
        slot.serverMessages = data.messages;
        slot.total = data.total;
        slot.hasMore = data.hasMore;
        slot.offset = (requestOptions.offset ?? 0) + data.messages.length;
        slot.fetchedAt = Date.now();
        slot.status = 'idle';
        this.trySettleLiveOverlay(sessionId, slot, true);
        recomputeMergedIfNeeded(slot);
        if (data.tokenUsage !== undefined) {
          slot.tokenUsage = data.tokenUsage;
        }

        this.notify(sessionId);
        return slot;
      } catch (error) {
        console.error(`[SessionStore] fetch failed for ${sessionId}:`, error);
        slot.status = 'error';
        this.notify(sessionId);
        return slot;
      }
    });
  }

  /**
   * Load one older page and prepend it to the server view.
   */
  async fetchMore(
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ): Promise<{ slot: SessionSlot; prependedCount: number }> {
    const slot = this.getSlot(sessionId);
    return enqueueHistoryMutation(slot, async () => {
      let prependedCount = 0;
      let changed = false;
      const canRequest = opts.canRequest ?? (() => true);
      if (!slot.hasMore || !canRequest()) return { slot, prependedCount };

      try {
        for (let attempt = 0; attempt < 2 && slot.hasMore; attempt++) {
          if (!canRequest()) break;

          const cachedMessages = slot.serverMessages;
          const expectedTotal = slot.total;
          const data = await this.fetchPage(sessionId, {
            limit: opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
            offset: slot.offset,
          });
          const olderMerge = mergeOlderServerPage(cachedMessages, data.messages);
          const shiftedWhileFetching = (
            data.total !== expectedTotal
            || olderMerge.overlapLength > 0
            || !olderPagePrecedesCachedHistory(data.messages, cachedMessages)
          );

          if (shiftedWhileFetching) {
            if (attempt > 0 || !canRequest()) break;
            const latestResult = await this.refreshLatestSlotFromServer(
              sessionId,
              slot,
              SESSION_MESSAGES_PAGE_SIZE,
              canRequest,
            );
            changed = changed || latestResult.changed;
            if (!latestResult.applied) break;
            continue;
          }

          slot.serverMessages = olderMerge.messages;
          slot.hasMore = data.hasMore;
          slot.total = data.total;
          slot.offset = slot.serverMessages.length;
          prependedCount = olderMerge.prependedCount;
          if (data.tokenUsage !== undefined) {
            slot.tokenUsage = data.tokenUsage;
          }
          recomputeMergedIfNeeded(slot);
          changed = true;
          break;
        }

        if (changed) this.notify(sessionId);
        return { slot, prependedCount };
      } catch (error) {
        console.error(`[SessionStore] fetchMore failed for ${sessionId}:`, error);
        if (changed) this.notify(sessionId);
        return { slot, prependedCount };
      }
    });
  }

  /**
   * Refreshes only the persisted tail and stitches it onto the contiguous
   * cached suffix, then attempts atomic handoff for any settling overlay.
   */
  async refreshLatestFromServer(
    sessionId: string,
    opts: {
      limit?: number;
      canRequest?: CanRequestHistory;
    } = {},
  ): Promise<{ slot: SessionSlot } & LatestHistoryRefreshResult> {
    const slot = this.getSlot(sessionId);

    return enqueueHistoryMutation(slot, async () => {
      try {
        const result = await this.refreshLatestSlotFromServer(
          sessionId,
          slot,
          opts.limit ?? SESSION_MESSAGES_PAGE_SIZE,
          opts.canRequest,
        );
        if (result.changed) this.notify(sessionId);
        return { slot, ...result };
      } catch (error) {
        console.error(`[SessionStore] latest refresh failed for ${sessionId}:`, error);
        return {
          slot,
          applied: false,
          changed: false,
          deferred: false,
          needsSettleRetry: false,
          settleAttempts: slot.liveOverlay?.settleAttempts ?? 0,
        };
      }
    });
  }

  private async refreshLatestSlotFromServer(
    sessionId: string,
    slot: SessionSlot,
    limit: number,
    canRequest: CanRequestHistory = () => true,
  ): Promise<LatestHistoryRefreshResult> {
    if (!canRequest()) {
      return {
        applied: false,
        changed: false,
        deferred: true,
        needsSettleRetry: false,
        settleAttempts: slot.liveOverlay?.settleAttempts ?? 0,
      };
    }

    const previousServerMessages = slot.serverMessages;
    const previousTotal = slot.total;
    const previousHasMore = slot.hasMore;
    const latestPage = await this.fetchPage(sessionId, {
      limit,
      offset: 0,
    });

    let nextServerMessages: NormalizedMessage[] | null = null;
    let nextHasMore = previousHasMore;

    if (!latestPage.hasMore) {
      nextServerMessages = latestPage.messages;
      nextHasMore = false;
    } else if (previousServerMessages.length === 0) {
      nextServerMessages = latestPage.messages;
      nextHasMore = true;
    } else {
      let fetchedWindow = latestPage.messages;
      let oldestFetchedPage = latestPage;
      let bridgeRowsFetched = 0;
      let reachedStartOfHistory = false;
      let mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

      while (
        mergedPage.overlapLength === 0
        && !hasReachedCachedTailTimeBoundary(previousServerMessages, fetchedWindow)
      ) {
        const bridgeRequest = planLatestPageBridge(
          previousServerMessages,
          latestPage.messages,
          previousTotal,
          latestPage.total,
          bridgeRowsFetched,
        );
        if (!bridgeRequest) break;
        if (!canRequest()) {
          return {
            applied: false,
            changed: false,
            deferred: true,
            needsSettleRetry: false,
            settleAttempts: slot.liveOverlay?.settleAttempts ?? 0,
          };
        }

        const bridgePage = await this.fetchPage(sessionId, bridgeRequest);
        if (bridgePage.total !== latestPage.total) {
          console.warn(`[SessionStore] History changed while bridging ${sessionId}; retaining cached suffix.`);
          return {
            applied: false,
            changed: false,
            deferred: false,
            needsSettleRetry: false,
            settleAttempts: slot.liveOverlay?.settleAttempts ?? 0,
          };
        }
        if (bridgePage.messages.length === 0) break;

        const bridgeMerge = mergeOlderServerPage(fetchedWindow, bridgePage.messages);
        if (
          bridgeMerge.overlapLength > 0
          || !olderPagePrecedesCachedHistory(bridgePage.messages, fetchedWindow)
        ) {
          console.warn(`[SessionStore] History shifted while bridging ${sessionId}; retaining cached suffix.`);
          return {
            applied: false,
            changed: false,
            deferred: false,
            needsSettleRetry: false,
            settleAttempts: slot.liveOverlay?.settleAttempts ?? 0,
          };
        }

        fetchedWindow = bridgeMerge.messages;
        oldestFetchedPage = bridgePage;
        bridgeRowsFetched += bridgePage.messages.length;
        mergedPage = mergeLatestServerPage(previousServerMessages, fetchedWindow);

        if (!bridgePage.hasMore) {
          reachedStartOfHistory = true;
          break;
        }
      }

      if (reachedStartOfHistory) {
        nextServerMessages = fetchedWindow;
        nextHasMore = false;
      } else if (mergedPage.overlapLength > 0) {
        nextServerMessages = mergedPage.messages;
        nextHasMore = resolveLatestPagePagination(
          previousServerMessages.length,
          nextServerMessages.length,
          previousHasMore,
          oldestFetchedPage.hasMore,
        ).hasMore;
      }
    }

    let changed = false;
    if (
      latestPage.tokenUsage !== undefined
      && !hasEquivalentTokenUsage(latestPage.tokenUsage, slot.tokenUsage)
    ) {
      slot.tokenUsage = latestPage.tokenUsage;
      changed = true;
    }

    if (!nextServerMessages) {
      if (latestPage.messages.length === 0) {
        console.warn(`[SessionStore] Could not bridge latest history for ${sessionId}; retaining cached suffix.`);
        return {
          applied: false,
          changed,
          deferred: false,
          needsSettleRetry: false,
          settleAttempts: slot.liveOverlay?.settleAttempts ?? 0,
        };
      }
      // The overlap vanished (a row was rewritten or filtered since the cached
      // page). Retaining the stale suffix would leave the view stuck until a
      // manual session switch; replace it with the authoritative latest page
      // exactly like the full fetch on switch does. Older pages reload on
      // scroll.
      console.warn(`[SessionStore] Could not bridge latest history for ${sessionId}; replacing cached suffix with the latest page.`);
      nextServerMessages = latestPage.messages;
      nextHasMore = latestPage.hasMore;
    }

    const serverContentUnchanged =
      nextServerMessages.length === previousServerMessages.length
      && latestPage.total === previousTotal
      && nextHasMore === previousHasMore
      && nextServerMessages.every((row, index) => normalizedRowsEquivalent(previousServerMessages[index], row));

    if (!serverContentUnchanged) {
      slot.serverMessages = nextServerMessages;
      slot.total = latestPage.total;
      slot.offset = nextServerMessages.length;
      slot.hasMore = nextHasMore;
    }
    slot.fetchedAt = Date.now();

    // Always attempt settle even when `serverMessages` itself was unchanged —
    // e.g. a mid-run refresh already loaded the final rows before `complete`
    // flipped the overlay to `settling`.
    const settle = this.trySettleLiveOverlay(sessionId, slot, true);
    const mergedChanged = recomputeMergedIfNeeded(slot);

    return {
      applied: true,
      changed: changed || settle.settled || mergedChanged || (!serverContentUnchanged && !slot.liveOverlay),
      deferred: false,
      needsSettleRetry: settle.needsRetry,
      settleAttempts: settle.attempts,
    };
  }

  /**
   * Append a realtime (WebSocket) message to the correct session slot.
   * Routes ephemeral notice ids to Zone 3, optimistic user prompts to
   * `beginOptimisticTurn`, and live engine rows to Zone 2 (`liveOverlay`).
   */
  appendRealtime(sessionId: string, msg: NormalizedMessage): void {
    if (typeof msg.id !== 'string' || msg.id.length === 0) {
      return;
    }
    if (isEphemeralNoticeId(msg.id)) {
      this.appendEphemeralNotice(sessionId, msg);
      return;
    }
    if (isOptimisticPromptRow(msg)) {
      this.beginOptimisticTurn(sessionId, msg, { useActiveRunContext: true });
      return;
    }

    const slot = this.getSlot(sessionId);
    const message: NormalizedMessage = msg.sessionId === sessionId ? msg : { ...msg, sessionId };
    const overlay = this.ensureLiveOverlayForEngineFrame(sessionId, slot);

    const updated =
      this.replaceOverlayRowById(overlay, message)
      ?? this.adoptEngineRow(overlay, message)
      ?? [...overlay.rows, message];
    this.commitOverlayRows(slot, overlay, updated);
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  private replaceOverlayRowById(
    overlay: LiveTurnOverlay,
    message: NormalizedMessage,
  ): NormalizedMessage[] | null {
    if (isVolatileMessageId(message.id)) {
      return null;
    }
    const index = overlay.rows.findIndex((row) => row.id === message.id);
    if (index < 0) {
      return null;
    }
    const next = [...overlay.rows];
    next[index] = { ...message, timestamp: overlay.rows[index].timestamp };
    return next;
  }

  private adoptEngineRow(
    overlay: LiveTurnOverlay,
    message: NormalizedMessage,
  ): NormalizedMessage[] | null {
    if (message.kind !== 'text' || isSubagentStep(message)) {
      return null;
    }

    if (message.role === 'assistant' && overlay.streamingPlaceholderId !== null) {
      const index = overlay.rows.findIndex((row) => row.id === overlay.streamingPlaceholderId);
      overlay.streamingPlaceholderId = null;
      if (index < 0) {
        return null;
      }
      const next = [...overlay.rows];
      next[index] = { ...message, timestamp: overlay.rows[index].timestamp };
      return next;
    }

    if (message.role === 'user' && !message.id.startsWith('local_')) {
      const index = overlay.rows.findIndex((row) => isOptimisticPromptRow(row));
      if (index < 0) {
        return null;
      }
      // Only adopt an optimistic prompt when this incoming user row is truly
      // the engine's echo of that prompt (Codex echoes UserMessage right at
      // turn start before assistant output). A mid-turn `chat.steer` arrives
      // after assistant/tool rows with different content and must append as
      // a distinct user row instead of overwriting the opening prompt.
      const standIn = overlay.rows[index];
      const hasOutputAfterStandIn = overlay.rows.slice(index + 1).some(isSubstantiveOutputRow);
      const sameBody = (message.content || '').trim() === (standIn.content || '').trim();
      if (hasOutputAfterStandIn && !sameBody) {
        return null;
      }
      const next = [...overlay.rows];
      next[index] = {
        ...message,
        timestamp: standIn.timestamp,
        // The live echo can omit attachments that the prompt already carries.
        ...(sameBody && !message.images?.length && standIn.images?.length ? { images: standIn.images } : {}),
        ...(sameBody && !message.files?.length && standIn.files?.length ? { files: standIn.files } : {}),
      };
      return next;
    }

    return null;
  }

  private upsertThinkingDelta(sessionId: string, msg: NormalizedMessage): void {
    const slot = this.getSlot(sessionId);
    const normalizedMessage: NormalizedMessage = msg.sessionId === sessionId ? msg : { ...msg, sessionId };
    const overlay = this.ensureLiveOverlayForEngineFrame(sessionId, slot);
    const nextRows = upsertThinkingRow(overlay.rows, normalizedMessage);
    this.commitOverlayRows(slot, overlay, nextRows);
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  private upsertToolUse(sessionId: string, msg: NormalizedMessage): void {
    const slot = this.getSlot(sessionId);
    const normalizedMessage: NormalizedMessage = msg.sessionId === sessionId ? msg : { ...msg, sessionId };
    const overlay = this.ensureLiveOverlayForEngineFrame(sessionId, slot);
    const nextRows = upsertToolUseRow(overlay.rows, normalizedMessage);
    this.commitOverlayRows(slot, overlay, nextRows);
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  /** Whether the session's data is stale (older than the threshold). */
  isStale(sessionId: string): boolean {
    const slot = this.slots.get(sessionId);
    if (!slot) return true;
    return Date.now() - slot.fetchedAt > STALE_THRESHOLD_MS;
  }

  private updateStreaming(
    sessionId: string,
    accumulatedStream: { content: string; provider: LLMProvider; providerRowKey?: string; startsStreamedText?: boolean },
  ): void {
    const slot = this.getSlot(sessionId);
    const overlay = this.ensureLiveOverlayForEngineFrame(sessionId, slot);
    const streamId = `__streaming_${sessionId}`;
    const idx = overlay.rows.findIndex((row) => row.id === streamId);
    const existing = idx >= 0 ? overlay.rows[idx] : undefined;
    const msg: NormalizedMessage = {
      id: streamId,
      sessionId,
      timestamp: existing?.timestamp ?? new Date().toISOString(),
      provider: accumulatedStream.provider,
      kind: 'stream_delta',
      content: accumulatedStream.content,
      providerRowKey: accumulatedStream.providerRowKey,
      ...(accumulatedStream.startsStreamedText ? { startsStreamedText: true } : {}),
    };
    const nextRows = idx >= 0
      ? overlay.rows.map((row, index) => (index === idx ? msg : row))
      : [...overlay.rows, msg];
    this.commitOverlayRows(slot, overlay, nextRows);
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  private finalizeStreaming(sessionId: string): void {
    const slot = this.slots.get(sessionId);
    const overlay = slot?.liveOverlay;
    if (!slot || !overlay) return;
    const streamId = `__streaming_${sessionId}`;
    const idx = overlay.rows.findIndex((row) => row.id === streamId);
    if (idx < 0) return;

    const stream = overlay.rows[idx];
    slot.streamedSegmentCount += 1;
    const placeholderId = buildStreamedTextPlaceholderId(sessionId, slot.streamedSegmentCount);
    const nextRows = [...overlay.rows];
    nextRows[idx] = {
      ...stream,
      id: placeholderId,
      kind: 'text',
      role: 'assistant',
    };
    slot.liveOverlay = {
      ...overlay,
      rows: nextRows,
      streamingPlaceholderId: placeholderId,
    };
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  private finalizeRunningTools(sessionId: string): void {
    const slot = this.slots.get(sessionId);
    const overlay = slot?.liveOverlay;
    if (!slot || !overlay) return;

    const settledToolIds = new Set(
      overlay.rows
        .filter((row) => row.kind === 'tool_result')
        .map((row) => row.toolId ?? ''),
    );
    const unpaired = new Map<string, NormalizedMessage>();
    for (const row of overlay.rows) {
      if (row.kind !== 'tool_use' || !row.toolId || settledToolIds.has(row.toolId)) {
        continue;
      }
      unpaired.set(row.toolId, row);
    }
    if (unpaired.size === 0) {
      return;
    }

    const synthetic: NormalizedMessage[] = [...unpaired.entries()].map(([toolId, row]) => ({
      id: `__finalized_${toolId}`,
      sessionId: row.sessionId,
      timestamp: new Date().toISOString(),
      provider: row.provider,
      kind: 'tool_result',
      toolId,
      content: '',
      toolResult: { content: '', isError: false },
    }));
    this.commitOverlayRows(slot, overlay, [...overlay.rows, ...synthetic]);
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  private appendStreamDelta(
    sessionId: string,
    message: NormalizedMessage,
    fallbackProvider: LLMProvider,
  ): void {
    const text = message.content || '';
    if (message.startsStreamedText) {
      this.accumulatedStreams.delete(sessionId);
    }
    const existing = this.accumulatedStreams.get(sessionId);
    if (
      existing
      && existing.providerRowKey !== message.providerRowKey
      && Boolean(existing.providerRowKey || message.providerRowKey)
    ) {
      this.flushStream(sessionId);
    }

    const current = this.accumulatedStreams.get(sessionId);
    this.accumulatedStreams.set(sessionId, {
      content: (current?.content ?? '') + text,
      provider: message.provider ?? current?.provider ?? fallbackProvider,
      providerRowKey: message.providerRowKey ?? current?.providerRowKey,
      ...(message.startsStreamedText || current?.startsStreamedText ? { startsStreamedText: true } : {}),
    });
    if (!this.streamTimers.has(sessionId)) {
      const timer = window.setTimeout(() => {
        this.streamTimers.delete(sessionId);
        const accumulatedStream = this.accumulatedStreams.get(sessionId);
        if (accumulatedStream) {
          this.updateStreaming(sessionId, accumulatedStream);
        }
      }, 100);
      this.streamTimers.set(sessionId, timer);
    }
  }

  private discardStreaming(sessionId: string): void {
    this.clearStreamBuffers(sessionId);
    const slot = this.slots.get(sessionId);
    const overlay = slot?.liveOverlay;
    if (!slot || !overlay) return;
    const streamId = `__streaming_${sessionId}`;
    if (!overlay.rows.some((row) => row.id === streamId)) return;
    slot.liveOverlay = {
      ...overlay,
      rows: overlay.rows.filter((row) => row.id !== streamId),
    };
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  private flushStream(sessionId: string): void {
    const timer = this.streamTimers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.streamTimers.delete(sessionId);
    }
    const accumulatedStream = this.accumulatedStreams.get(sessionId);
    if (accumulatedStream?.content) {
      this.accumulatedStreams.delete(sessionId);
      this.updateStreaming(sessionId, accumulatedStream);
      this.finalizeStreaming(sessionId);
    }
  }

  private noteSeq(sessionId: string, seq: number): void {
    const known = this.resumeSeqs.get(sessionId) ?? 0;
    if (seq > known) {
      this.resumeSeqs.set(sessionId, seq);
    }
  }

  /** The `lastSeq` a `chat.subscribe` for this session should resume from. */
  getResumeSeq(sessionId: string): number {
    return this.getStreamEpoch(sessionId) ? this.eventReplay.cursor(sessionId) : this.resumeSeqs.get(sessionId) ?? 0;
  }

  /**
   * Drops every session's pending stream buffer and cancels its throttle
   * timer. Consumer: ChatInterface's teardown (unmount / New Session / no
   * session selected).
   */
  resetStreamingState(): void {
    for (const timer of this.streamTimers.values()) {
      clearTimeout(timer);
    }
    this.streamTimers.clear();
    this.accumulatedStreams.clear();
  }

  /**
   * Drops every persisted row from `anchorId` onwards after an edit replaced
   * an already-sent message, clears the old live overlay, and re-anchors the
   * replacement optimistic prompt (if present) on the surviving persisted tail.
   */
  private truncateAt(sessionId: string, anchorId: string): void {
    const slot = this.slots.get(sessionId);
    if (!slot) return;

    const cutIndex = slot.serverMessages.findIndex(
      (message) => message.transcriptAnchorId === anchorId,
    );
    if (cutIndex < 0) return;

    const replacements = (slot.liveOverlay?.rows ?? EMPTY).filter(
      (message) => message.replacesAnchorId === anchorId,
    );

    slot.serverMessages = slot.serverMessages.slice(0, cutIndex);
    this.clearLiveOverlay(sessionId, slot);

    const replacement = replacements.length > 0 ? replacements[replacements.length - 1] : null;
    if (replacement) {
      const survivingTail = slot.serverMessages[slot.serverMessages.length - 1];
      slot.liveOverlay = this.createLiveOverlay(slot, {
        ownership: 'full_turn',
        baseServerRowId: survivingTail?.id ?? null,
        isBackgroundReport: false,
        rows: [replacement],
      });
    }

    slot.total = slot.serverMessages.length;
    slot.offset = slot.serverMessages.length;
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  /** Merged messages for a session (for rendering). */
  getMessages(sessionId: string): NormalizedMessage[] {
    return this.slots.get(sessionId)?.merged ?? [];
  }

  /** Session slot (for status, pagination info, etc.). */
  getSessionSlot(sessionId: string): SessionSlot | undefined {
    return this.slots.get(sessionId);
  }

  /** Active background tasks for a session. */
  getBackgroundTasks(sessionId: string): ActiveBackgroundTask[] {
    return this.slots.get(sessionId)?.backgroundTasks ?? [];
  }

  /** Used by chat's queue and notifications to wait for the background reply as well as execution. */
  hasPendingBackgroundWork(sessionId: string): boolean {
    const slot = this.slots.get(sessionId);
    return Boolean(slot?.backgroundTasks.length || slot?.backgroundWorkPending);
  }

  /**
   * Used by the viewed session's activity indicator: the earliest task's start,
   * or when the reply phase began once the cards are gone. Undefined while idle.
   */
  getBackgroundWorkStartedAt(sessionId: string): number | undefined {
    const slot = this.slots.get(sessionId);
    if (!slot?.backgroundTasks.length) return slot?.backgroundWorkSince;
    return Math.min(...slot.backgroundTasks.map((task) => task.startedAt));
  }

  /** Used by the viewed session's activity indicator to decide whether its background phase offers Stop. */
  canInterruptBackgroundWork(sessionId: string): boolean {
    return this.slots.get(sessionId)?.backgroundCanInterrupt !== false;
  }

  /** Used by the composer: whether a message sent during this session's background work has to wait for it. */
  backgroundWorkQueuesInput(sessionId: string): boolean {
    return this.slots.get(sessionId)?.backgroundWorkQueuesInput !== false;
  }

  private setBackgroundState(
    sid: string,
    tasks: ActiveBackgroundTask[],
    pending: unknown,
    canInterrupt: unknown,
    queuesInput: unknown,
  ): void {
    const slot = this.getSlot(sid);
    const wasPending = this.hasPendingBackgroundWork(sid);
    slot.backgroundTasks = tasks;
    slot.backgroundWorkPending = typeof pending === 'boolean' ? pending : undefined;
    slot.backgroundCanInterrupt = typeof canInterrupt === 'boolean' ? canInterrupt : undefined;
    slot.backgroundWorkQueuesInput = typeof queuesInput === 'boolean' ? queuesInput : undefined;
    if (!this.hasPendingBackgroundWork(sid)) {
      slot.backgroundWorkSince = undefined;
    } else if (!wasPending) {
      slot.backgroundWorkSince = Date.now();
    }
    this.notify(sid);
  }
}

/**
 * Whether a persisted top-level user row is the durable copy of a live user
 * prompt. Consumed by `sessionTimelineStore` for seamless handoff and overlay
 * settlement.
 *
 * Stable engine ids identify the same persisted row outright. A client-side
 * `local_*` optimistic prompt has no engine id until its copy lands, so it may
 * only hand off to a user row with the same trimmed text — engine-injected
 * user rows (task notifications, attachments) must never stand in for it.
 */
function isPersistedCopyOfUserPrompt(
  liveRow: NormalizedMessage,
  serverRow: NormalizedMessage,
): boolean {
  if (liveRow.id === serverRow.id) return true;
  if (liveRow.providerRowKey && liveRow.providerRowKey === serverRow.providerRowKey) return true;
  if (!isOptimisticPromptRow(liveRow)) return false;
  return (liveRow.content ?? '').trim() === (serverRow.content ?? '').trim();
}
