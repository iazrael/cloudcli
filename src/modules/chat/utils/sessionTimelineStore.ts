/**
 * Session Timeline Store
 *
 * Framework-free owner of one app's chat timelines: for every session it
 * holds the persisted rows (server pages), the live rows (websocket frames),
 * the merged view, pagination metadata, the stream-segment buffers, and the
 * reconnect resume seq. React attaches as a thin adapter (`useSessionStore`)
 * that instantiates one store per app mount and re-renders on the active
 * session's notify; nothing in here imports React.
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
 * Ordering contracts that live INSIDE this module (each was a past bug):
 * - `applyServerEvent` flushes the buffered stream segment before applying any
 *   content-bearing frame (the routing table owns the gate), or a whole
 *   turn's text landed in one streaming bubble. A subagent's step
 *   (`parentToolUseId`) passes without flushing, or the parent's reply was
 *   cut into one fragment per step.
 * - `pruneRealtimeSupersededByServer` runs before the content-level bail-out
 *   of a latest refresh, or a delayed ws replay row survives forever.
 * - A drifting tail-relative offset during an older-page fetch is realigned
 *   by one bounded latest-page refresh before the retry.
 * - The streaming row's timestamp anchors at segment start and never
 *   refreshes, so the finalized text sorts ahead of the turn's later tool
 *   calls.
 * - Server history and realtime rows are stable-merged: each source keeps its
 *   own order because their wall clocks are not a shared causal clock.
 * - A text segment the engine never closes (agy waiting silently on a
 *   background command) is owned by history once its turn's last persisted row
 *   holds exactly its body: the merge skips it and the prune drops it with its
 *   buffer, or the same reply rendered twice for the whole wait.
 *
 * Consumer: `useSessionStore` (the React adapter) is the only production
 * consumer; `sessionTimelineStore.test.ts` and the hook-level
 * `sessionTimelineSequences.test.ts` drive it with scripted pages — frames go
 * through `applyServerEvent`, history through the fetch methods.
 */

import { SessionEventReplay } from '@/modules/chat/utils/sessionEventReplay';
import { sideQuestionStore } from '@/modules/chat/hooks/useSideQuestions';
import { isVolatileMessageId } from '@shared/protocol/messageKinds';
import { authenticatedFetch } from '@/shared/api';
import type { ActiveBackgroundTask, LLMProvider, NormalizedMessage, ServerEvent } from '@/shared/types';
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
  reconcileOptimisticPrompts,
  upsertToolUseRow,
} from '@/modules/chat/utils/sessionMessageReconciliation';
import type { PendingPrompt } from '@/modules/chat/utils/sessionMessageReconciliation';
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
  compareMessagesChronologically,
  readMessageTime,
  reconcileProviderRowText,
} from '@/modules/chat/utils/sessionMessageTurnDedupe';

// ─── Per-session slot ────────────────────────────────────────────────────────

export type SessionStatus = 'idle' | 'loading' | 'streaming' | 'error';

export type SessionSlot = {
  serverMessages: NormalizedMessage[];
  realtimeMessages: NormalizedMessage[];
  /**
   * What the transcript held when each optimistic prompt was sent, so the
   * prompt can be paired with its persisted copy without consulting a clock,
   * an array length or the prompt's own text. Entries are dropped with the
   * row they describe.
   */
  pendingPrompts: Map<string, PendingPrompt>;
  /**
   * Remembers which persisted user row took over each optimistic prompt. The
   * pairing outlives paginated server windows so a session reload cannot
   * revive already-retired prompts when their server rows fall outside the
   * latest page; the retained local row still anchors unfinished live work.
   */
  retiredOptimisticUserAnchors: Map<string, string>;
  /**
   * Optimistic prompts whose pairing has been proven — the fact a live row
   * needs before it may reconcile against that turn's persisted rows. Proof
   * can rest on a send-time anchor or on the run having ended; the latter is
   * cleared by the next send (`runEnded`), so it is latched here to keep the
   * finished turn nameable however late its persisted reply indexes.
   */
  provenOptimisticUserAnchors: Set<string>;
  /**
   * The placeholder row holding streamed text that no engine row has claimed
   * yet, or `null`. Every engine follows a streamed segment with a real row
   * carrying its own id; until that row arrives the placeholder is all the
   * reply the transcript has.
   */
  streamingPlaceholderId: string | null;
  /** Counts streamed segments so their placeholders get distinct ids. */
  streamedSegmentCount: number;
  /**
   * Whether this session's run has finished. A finished run is the deadline
   * for every placeholder: once the transcript has been refreshed after it,
   * anything still unmatched is retired rather than left on screen forever.
   */
  runEnded: boolean;
  /**
   * For each realtime row, the id of the last server row that was already
   * present when the row first arrived — everything the transcript held by
   * then necessarily happened before it. Recorded once per row and never
   * revised, this is the arrival half of the merge's causal ordering; the
   * empty string means the transcript was empty and the row has no floor.
   */
  realtimeArrivalAnchors: Map<string, string>;
  merged: NormalizedMessage[];
  /** @internal Cache-invalidation refs for computeMerged */
  _lastServerRef: NormalizedMessage[];
  _lastRealtimeRef: NormalizedMessage[];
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
}

const EMPTY: NormalizedMessage[] = [];
const SESSION_HISTORY_REQUEST_TIMEOUT_MS = 30_000;

// ─── Stale threshold ─────────────────────────────────────────────────────────

const STALE_THRESHOLD_MS = 30_000;

const MAX_REALTIME_MESSAGES = 500;

/** How long a subscribe backlog may stay open before the store stops waiting for its tail. */
const REPLAY_BACKLOG_TIMEOUT_MS = 3_000;

function createEmptySlot(): SessionSlot {
  return {
    serverMessages: EMPTY,
    realtimeMessages: EMPTY,
    pendingPrompts: new Map(),
    retiredOptimisticUserAnchors: new Map(),
    provenOptimisticUserAnchors: new Set(),
    streamingPlaceholderId: null,
    streamedSegmentCount: 0,
    runEnded: false,
    realtimeArrivalAnchors: new Map(),
    merged: EMPTY,
    _lastServerRef: EMPTY,
    _lastRealtimeRef: EMPTY,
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

    // The server sends the session's whole side-question list on every page
    // (not just the page's own rows), so the store is replaced here rather
    // than merged, regardless of which page this request fetched.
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

type LatestHistoryRefreshResult = {
  applied: boolean;
  changed: boolean;
  deferred: boolean;
};

export type CanRequestHistory = () => boolean;

// Token usage is JSON response data, so compare its serialized value instead
// of treating each freshly parsed response object as a state change.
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

/**
 * The id of the row that holds a streamed segment's text until the engine's
 * own row for that segment arrives.
 *
 * Streaming deltas carry no id of their own — they are fragments of a row
 * that does not exist yet — so the text has to live somewhere addressable
 * while it arrives. Every engine follows the segment with a real row that
 * has an engine-derived id, and `adoptStreamedSegment` swaps it in; the
 * placeholder is what the transcript shows in between.
 */
function buildStreamedTextPlaceholderId(sessionId: string, segment: number): string {
  return `__streamed_${sessionId}_${segment}`;
}

/** Whether a frame is a subagent's step, shown inside its `Agent` card. */
function isSubagentStep(message: NormalizedMessage | null): boolean {
  return Boolean(message?.parentToolUseId);
}

/** Whether a row is streamed text still waiting for the engine's own row. */
function isStreamedTextPlaceholder(message: NormalizedMessage): boolean {
  return message.id.startsWith('__streamed_');
}

/** Whether a row is streamed text whose segment is still open — deltas keep growing it. */
function isOpenStreamRow(message: NormalizedMessage): boolean {
  return message.id.startsWith('__streaming_');
}

/**
 * Whether a row is a streamed segment the wire named no step for, so only its
 * body can relate it to history: the open `__streaming_` row or a finalized
 * `__streamed_` placeholder, either carrying no `providerRowKey`.
 */
function isUnkeyedStreamedRow(message: NormalizedMessage): boolean {
  return !message.providerRowKey && (isOpenStreamRow(message) || isStreamedTextPlaceholder(message));
}

/**
 * The persisted rows of the turn a live row belongs to, or an empty list when
 * that turn cannot be proven.
 *
 * The turn is named by the nearest user row above the live row, and the
 * pairing computed by `reconcileOptimisticPrompts` says which persisted row
 * that prompt became. Proof comes from that pairing or from a transcript
 * anchor — never from what the prompt says, which is how an identical prompt
 * from an earlier turn used to be accepted as proof.
 */
function resolveRealtimeTurnServerRows(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
  provenAnchors: Map<string, string>,
  message: NormalizedMessage,
): NormalizedMessage[] {
  const realtimeIndex = realtimeMessages.findIndex((candidate) => candidate.id === message.id);
  if (realtimeIndex < 0) return [];

  let turnStart = -1;
  let namedByLivePrompt = false;
  for (let index = realtimeIndex - 1; index >= 0; index -= 1) {
    const candidate = realtimeMessages[index];
    if (candidate.kind !== 'text' || candidate.role !== 'user') {
      continue;
    }
    namedByLivePrompt = true;
    // Only a proven pairing may name the turn. A prompt paired on the
    // permissive path — sent before any history was loaded — can point at
    // an older turn that merely happens to be the newest one in the
    // window, and fingerprinting against it would hide a real card.
    const pairedServerId = provenAnchors.get(candidate.id)
      ?? (candidate.id.startsWith('local_') ? null : candidate.id);
    turnStart = pairedServerId === null
      ? -1
      : serverMessages.findIndex((row) => row.id === pairedServerId);
    if (turnStart < 0 && candidate.transcriptAnchorId) {
      turnStart = serverMessages.findIndex((row) => row.transcriptAnchorId === candidate.transcriptAnchorId);
    }
    break;
  }

  // A live prompt that cannot be placed leaves the turn unproven; falling
  // back to the newest persisted turn would be a guess about which turn
  // this row belongs to, and a wrong one hides a card the user ran.
  if (turnStart < 0 && namedByLivePrompt) {
    return [];
  }

  if (turnStart < 0) {
    // No live prompt names this turn (a tab that did not send, a session
    // resumed mid-run). A live row cannot precede a turn already on disk,
    // so it belongs to the newest persisted one.
    for (let index = serverMessages.length - 1; index >= 0; index -= 1) {
      const candidate = serverMessages[index];
      if (candidate.kind === 'text' && candidate.role === 'user') {
        turnStart = index;
        break;
      }
    }
  }
  if (turnStart < 0) return [];

  const turnEnd = serverMessages.findIndex(
    (candidate, index) => index > turnStart && candidate.kind === 'text' && candidate.role === 'user',
  );
  return serverMessages.slice(turnStart, turnEnd < 0 ? undefined : turnEnd);
}

/** What a bounded content comparison concluded about one unkeyed segment. */
type StreamedPlaceholderReconciliation =
  | { verdict: 'retain' }
  | { verdict: 'retire' }
  | { verdict: 'supersede'; serverMessageId: string };

/**
 * Reconciles a streamed segment that carries no row key against the
 * persisted assistant rows of its own turn.
 *
 * The Antigravity ACP engine names a transcript step only in its persisted
 * record, so its live deltas can carry no `providerRowKey` and the segment's
 * placeholder has no identity to join on — the exact gap that left a reply
 * on screen twice once history landed its keyed twin. The comparison stays
 * inside the proven turn and concludes only on full-body shapes: an exact
 * twin retires the live copy (history owns it), a complete persisted row
 * that starts with the closed segment is the same reply held more fully and
 * retires it too, and a truncated persisted row the segment extends yields
 * to the fuller live copy until the full transcript catches up. Anything
 * else — a different body, a partial overlap, a row of another turn —
 * retains the placeholder, so output that exists nowhere else is never
 * deleted on a guess.
 */
function reconcileStreamedPlaceholderByContent(
  placeholder: NormalizedMessage,
  serverTurnRows: NormalizedMessage[],
): StreamedPlaceholderReconciliation {
  // The persisted reader trims every body it stores, while the placeholder
  // holds the deltas as they arrived; comparing the raw live text would fail
  // every shape test on a segment that merely ends in whitespace, and the
  // trimmed persisted twin could never claim it.
  const liveContent = (placeholder.content || '').trim();
  if (!liveContent) return { verdict: 'retain' };
  const candidates = serverTurnRows.filter((row) =>
    row.kind === 'text'
    && row.role === 'assistant'
    && row.provider === placeholder.provider
    && Boolean(row.content),
  );
  // Exact twin first, so a truncated sibling can never steal a segment whose
  // complete persisted copy is also in the turn.
  if (candidates.some((row) => (row.content || '').trim() === liveContent)) {
    return { verdict: 'retire' };
  }
  for (const row of candidates) {
    const serverContent = (row.content || '').trim();
    if ((row.contentCompleteness ?? 'complete') === 'complete') {
      if (serverContent.startsWith(liveContent)) return { verdict: 'retire' };
    } else if (liveContent.startsWith(serverContent)) {
      return { verdict: 'supersede', serverMessageId: row.id };
    }
  }
  return { verdict: 'retain' };
}

/**
 * Reconciles a text segment that is still streaming against the persisted
 * rows of its own turn.
 *
 * An engine need not ever close a text segment: agy holds its turn open on a
 * background command and sends nothing after the model's last words, so no
 * `stream_end` finalizes the placeholder, and history's copy of the same reply
 * rendered beside the open `__streaming_` row for the whole wait. The engine's
 * record is then the only thing that can say the step is finished, so the
 * comparison is stricter than a finalized placeholder's: the turn's LAST
 * persisted row must be an assistant row holding exactly this body.
 *
 * A prefix is never accepted — the segment may still be growing, and closing
 * it on a prefix would cut the deltas that follow into a tail no persisted
 * row matches. Nor is an earlier row of the turn: a new reply that happens to
 * open with an earlier reply's whole text is not that row. The last-row
 * requirement rules it out, since agy persists a tool row (or ends the turn)
 * between one text step and the next.
 */
function reconcileOpenStreamByContent(
  stream: NormalizedMessage,
  serverTurnRows: NormalizedMessage[],
): StreamedPlaceholderReconciliation {
  // Trimmed for the same reason the placeholder comparison is: the persisted
  // reader trims the bodies it stores, the live row keeps its deltas as sent.
  const liveContent = (stream.content || '').trim();
  if (!liveContent) return { verdict: 'retain' };
  const last = serverTurnRows[serverTurnRows.length - 1];
  if (
    !last
    || last.kind !== 'text'
    || last.role !== 'assistant'
    || last.provider !== stream.provider
    || (last.content || '').trim() !== liveContent
  ) {
    return { verdict: 'retain' };
  }
  return { verdict: 'retire' };
}

/**
 * The verdict an unkeyed streamed segment earns against its proven turn: an
 * open segment is held to `reconcileOpenStreamByContent`, a finalized
 * placeholder to `reconcileStreamedPlaceholderByContent`.
 */
function reconcileUnkeyedStream(
  message: NormalizedMessage,
  serverTurnRows: NormalizedMessage[],
): StreamedPlaceholderReconciliation {
  return isOpenStreamRow(message)
    ? reconcileOpenStreamByContent(message, serverTurnRows)
    : reconcileStreamedPlaceholderByContent(message, serverTurnRows);
}

/**
 * After a server refresh, drop the realtime rows the persisted transcript
 * already owns.
 *
 * Every engine derives a transcript row's id from its own record, so a live
 * row and its persisted copy arrive under the same id and this is a set
 * membership test — no text comparison, no turn reconstruction, no array
 * arithmetic. Rows not yet on disk (common right after `complete`, while
 * indexing lags) stay, so the pane never flashes the empty state.
 *
 * Three kinds of row have no engine id to be matched on, and each has a
 * bounded way out rather than an open-ended guess:
 *
 * - the optimistic prompt, retired against the persisted user row that
 *   appeared after the transcript position recorded at send time;
 * - the streamed-text segment, retired once the engine's own row for the
 *   segment arrives, a persisted row reconciles with it by
 *   `providerRowKey`, or — for the ACP segments whose engine names no step
 *   on the wire — its own proven turn provably holds its full body; a segment
 *   still open only once the turn's last persisted row holds exactly that
 *   body, since no `stream_end` names its end while the engine waits silently;
 * - the synthetic settle row, which leaves with the card it settles.
 */
function pruneRealtimeSupersededByServer(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
  slot: Pick<SessionSlot, 'pendingPrompts' | 'retiredOptimisticUserAnchors' | 'provenOptimisticUserAnchors' | 'runEnded' | 'streamingPlaceholderId'>,
): NormalizedMessage[] {
  if (realtimeMessages.length === 0) {
    return realtimeMessages;
  }

  const serverIds = new Set(serverMessages.map((message) => message.id));
  const claimedServerRowIds = new Set<string>();
  const allServerTools = collectServerToolCalls(serverMessages);

  // Optimistic prompts are kept in `realtimeMessages` even once retired: they
  // are what records where each turn begins, which the merge needs to place a
  // live reply below its own prompt. Hiding them is the merge's job.
  const { retiredAnchors, provenAnchors } = reconcileOptimisticPrompts(
    serverMessages,
    realtimeMessages,
    slot.pendingPrompts,
    slot.runEnded,
    slot.retiredOptimisticUserAnchors,
    slot.provenOptimisticUserAnchors,
  );
  for (const [localId, serverId] of retiredAnchors) {
    slot.retiredOptimisticUserAnchors.set(localId, serverId);
  }
  for (const localId of provenAnchors.keys()) {
    slot.provenOptimisticUserAnchors.add(localId);
  }

  const serverTurnForRealtimeRow = (message: NormalizedMessage): NormalizedMessage[] =>
    resolveRealtimeTurnServerRows(serverMessages, realtimeMessages, provenAnchors, message);

  const retained = realtimeMessages.filter((message) => {
    if (serverIds.has(message.id)) {
      return false;
    }

    if (isOptimisticPromptRow(message)) {
      return true;
    }

    // An unkeyed segment still streaming is judged by its proven turn the way
    // a placeholder is, on the stricter open-segment rule: agy may never send
    // the `stream_end` that would finalize it. A keyed open segment stays with
    // the key rule the merge applies.
    if (isOpenStreamRow(message) && !message.providerRowKey) {
      return reconcileOpenStreamByContent(message, serverTurnForRealtimeRow(message)).verdict !== 'retire';
    }

    if (isStreamedTextPlaceholder(message)) {
      // Only a row that provably holds the same text may retire it: the
      // engine's own row (handled by the id test above and by
      // `adoptStreamedSegment`), a persisted row the provider reconciles
      // by key, or — for the unkeyed ACP segments that carry no key at
      // all — the segment's own proven turn holding its full body.
      // Retiring it on a timer or at the end of the run would delete output
      // that exists nowhere else — several engines print text they never
      // persist.
      if (!message.providerRowKey) {
        return reconcileStreamedPlaceholderByContent(message, serverTurnForRealtimeRow(message)).verdict !== 'retire';
      }
      return reconcileProviderRowText(message, serverMessages).winner !== 'server';
    }

    if (message.kind === 'tool_use' && message.toolId) {
      // An engine that names a call the same way on both transports is
      // already handled by the id test above; this catches the ones whose row
      // ids differ but whose native call id does not.
      if (claimExactServerToolCall(message, allServerTools, claimedServerRowIds)) {
        return false;
      }
      // Codex has no shared identity for a tool call at all: the rollout
      // records it as `ctc_…`/`call_…` while the live stream announces
      // `exec-…`, and nothing links the two but the command itself. Matching
      // by argument fingerprint is the only way to recognise the card, so it
      // is confined to the one persisted turn the prompt pairing proves —
      // never across turns, where an identical command is a real second call.
      const serverTools = collectServerToolCalls(serverTurnForRealtimeRow(message));
      if (claimMatchingServerToolCall(message, serverTools, claimedServerRowIds)) {
        return false;
      }
    }

    return true;
  });

  // A synthesized finalize row exists to settle one unpaired live card. Once
  // that card is gone (pruned as an echo above), the synthetic matches no
  // prune branch and no server id, so it would survive forever.
  const retainedToolUseIds = new Set(
    retained
      .filter((message) => message.kind === 'tool_use' && message.toolId)
      .map((message) => message.toolId as string),
  );
  const pruned = retained.filter((message) => {
    if (message.kind === 'tool_result' && message.id.startsWith('__finalized_')) {
      return message.toolId !== undefined && retainedToolUseIds.has(message.toolId);
    }
    return true;
  });
  // A prune that retired the placeholder the adoption pointer names must
  // clear the pointer, or the next engine row appends beside the gap instead
  // of taking its place and its segment-start timestamp.
  if (slot.streamingPlaceholderId && !pruned.some((row) => row.id === slot.streamingPlaceholderId)) {
    slot.streamingPlaceholderId = null;
  }
  return pruned;
}

/**
 * Resolves, for each realtime row, the lowest server index it may be placed
 * after.
 *
 * A realtime row belongs to the turn opened by the nearest optimistic user row
 * above it — `realtimeMessages` is append-ordered, so that relationship is
 * already recorded by position and needs no extra field. Once the persisted
 * copy of that user turn retires the optimistic row, the pair is split across
 * the two sources; `retiredAnchors` says which server row took over, and that
 * row's index becomes the floor its turn's live rows may not sort above.
 *
 * Rows whose turn has no persisted counterpart yet get no floor and fall back
 * to timestamp placement.
 */
function resolveRealtimeFloors(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
  retiredAnchors: Map<string, string>,
  arrivalAnchors: Map<string, string>,
): Map<string, number> {
  const serverIndexById = new Map(serverMessages.map((message, index) => [message.id, index]));
  const floors = new Map<string, number>();
  let turnFloor: number | null = null;

  for (const message of realtimeMessages) {
    if (message.kind === 'text' && message.role === 'user') {
      // A live user row opens a turn. Its floor is the persisted copy of that
      // prompt — the row an optimistic stand-in was retired against, or the
      // engine's own row once the transcript holds it. A prompt with no
      // persisted copy yet ends the previous turn without opening a floored
      // one: its rows cannot be placed relative to a server row that does not
      // exist.
      const anchorServerId = retiredAnchors.get(message.id) ?? message.id;
      const anchorIndex = serverIndexById.get(anchorServerId);
      turnFloor = anchorIndex === undefined ? null : anchorIndex;
      continue;
    }

    const arrivalAnchorId = arrivalAnchors.get(message.id);
    const arrivalFloor = arrivalAnchorId ? serverIndexById.get(arrivalAnchorId) : undefined;

    // Both floors are statements about the same row, so the later one wins:
    // the turn anchor knows which user turn caused it, the arrival anchor
    // knows what the transcript already held when it appeared.
    const floor = turnFloor !== null && arrivalFloor !== undefined
      ? Math.max(turnFloor, arrivalFloor)
      : turnFloor ?? arrivalFloor;

    if (floor !== undefined && floor !== null) {
      floors.set(message.id, floor);
    }
  }

  return floors;
}

/**
 * Interleaves two already ordered sources without reordering either source.
 *
 * Each source's own order is authoritative — server rows follow the transcript,
 * realtime rows follow arrival. Only the interleave has to be decided, and the
 * two sources' timestamps come from different machines, so a causal anchor
 * decides it wherever one exists: a realtime row is held back until every
 * server row up to and including its turn's anchor has been emitted.
 * Timestamps place only the rows no anchor covers.
 */
function stableMergeMessageSources(
  serverMessages: NormalizedMessage[],
  realtimeMessages: NormalizedMessage[],
  realtimeTurnFloors: Map<string, number> = new Map(),
): NormalizedMessage[] {
  const merged: NormalizedMessage[] = [];
  let serverIndex = 0;
  let realtimeIndex = 0;

  while (serverIndex < serverMessages.length && realtimeIndex < realtimeMessages.length) {
    const realtimeMessage = realtimeMessages[realtimeIndex];
    const floor = realtimeTurnFloors.get(realtimeMessage.id);
    const heldBackByAnchor = floor !== undefined && serverIndex <= floor;

    if (
      heldBackByAnchor
      || compareMessagesChronologically(serverMessages[serverIndex], realtimeMessage) <= 0
    ) {
      merged.push(serverMessages[serverIndex]);
      serverIndex++;
    } else {
      merged.push(realtimeMessage);
      realtimeIndex++;
    }
  }

  merged.push(
    ...serverMessages.slice(serverIndex),
    ...realtimeMessages.slice(realtimeIndex),
  );
  return merged;
}

function computeMerged(
  server: NormalizedMessage[],
  realtime: NormalizedMessage[],
  arrivalAnchors: Map<string, string>,
  slot: Pick<SessionSlot, 'pendingPrompts' | 'retiredOptimisticUserAnchors' | 'provenOptimisticUserAnchors' | 'runEnded'>,
): NormalizedMessage[] {
  if (realtime.length === 0) {
    return server;
  }

  const serverIds = new Set(server.map((message) => message.id));
  const { retiredAnchors, provenAnchors } = reconcileOptimisticPrompts(
    server,
    realtime,
    slot.pendingPrompts,
    slot.runEnded,
    slot.retiredOptimisticUserAnchors,
    slot.provenOptimisticUserAnchors,
  );
  for (const [localId, serverId] of retiredAnchors) {
    slot.retiredOptimisticUserAnchors.set(localId, serverId);
  }
  for (const localId of provenAnchors.keys()) {
    slot.provenOptimisticUserAnchors.add(localId);
  }
  // Retired prompts stay in `realtime` as turn boundaries; the merge is where
  // they stop being rendered.
  const reconciledRealtime = realtime.filter(
    (message) => !slot.retiredOptimisticUserAnchors.has(message.id),
  );
  if (server.length === 0) {
    return reconciledRealtime;
  }
  const providerRowReconciliations = new Map<string, ReturnType<typeof reconcileProviderRowText>>();
  const reconcileRealtimeProviderRow = (message: NormalizedMessage) => {
    const cached = providerRowReconciliations.get(message.id);
    if (cached) {
      return cached;
    }
    const reconciliation = reconcileProviderRowText(message, server);
    providerRowReconciliations.set(message.id, reconciliation);
    return reconciliation;
  };
  // Every unkeyed streamed segment's verdict against its proven turn, computed
  // once: it names the persisted rows a fuller segment supersedes and, below,
  // keeps a retired segment out of the view until the prune drops its row.
  const unkeyedStreamVerdicts = new Map<string, StreamedPlaceholderReconciliation>();
  const serverRowsSupersededByRealtime = new Set(
    reconciledRealtime.flatMap((message) => {
      // An unkeyed streamed segment that holds the fuller body retires the
      // truncated persisted variant (the full transcript has not caught up
      // yet); the keyed rows below reconcile the same way through their key.
      if (isUnkeyedStreamedRow(message)) {
        // Retired prompts stay in `realtime` as turn boundaries, so the turn
        // lookup scans the unfiltered list, exactly like the prune pass does.
        const verdict = reconcileUnkeyedStream(
          message,
          resolveRealtimeTurnServerRows(server, realtime, provenAnchors, message),
        );
        unkeyedStreamVerdicts.set(message.id, verdict);
        return verdict.verdict === 'supersede' ? [verdict.serverMessageId] : [];
      }
      if (
        !message.providerRowKey
        || !((message.kind === 'text' && message.role === 'assistant') || message.kind === 'stream_delta')
      ) {
        return [];
      }
      const reconciliation = reconcileRealtimeProviderRow(message);
      return reconciliation.winner === 'realtime' && reconciliation.serverMessageId
        ? [reconciliation.serverMessageId]
        : [];
    }),
  );
  const extra = reconciledRealtime.filter((message) => {
    // The id is the join. Everything below covers only the rows that have no
    // engine id yet: streamed text still waiting for its row, and the rows
    // whose engines reconcile through `providerRowKey` instead.
    if (serverIds.has(message.id)) {
      return false;
    }
    if (message.kind === 'thinking' && isThinkingRowEchoOnServer(message, server)) {
      return false;
    }
    // History already owns a streamed segment its proven turn holds in full.
    // The prune drops the row itself when history is applied; until then — a
    // segment a subscribe replay rebuilt after the last refresh, or a
    // `stream_end` that landed late in the same replay — it stays out of the
    // view, or the reply rendered twice for as long as the engine stayed silent.
    if (unkeyedStreamVerdicts.get(message.id)?.verdict === 'retire') {
      return false;
    }
    if (
      (message.kind === 'text' && message.role === 'assistant')
      || message.kind === 'stream_delta'
    ) {
      if (reconcileRealtimeProviderRow(message).winner === 'server') {
        return false;
      }
    }
    return true;
  });

  const prunedServer = server.filter((message) => !serverRowsSupersededByRealtime.has(message.id));

  if (extra.length === 0) {
    return prunedServer;
  }

  // Interleave the two sources without reordering either one. Placement
  // follows each live row's causal anchor where one exists; the clocks only
  // place rows no anchor covers.
  return stableMergeMessageSources(
    prunedServer,
    extra,
    resolveRealtimeFloors(
      prunedServer,
      realtime,
      slot.retiredOptimisticUserAnchors,
      arrivalAnchors,
    ),
  );
}

/**
 * Stamps every realtime row that does not have one yet with the transcript
 * tail as it stands right now.
 *
 * This runs on the same pass that rebuilds the merged view, which happens
 * after every slot mutation, so a row is stamped on the recompute triggered by
 * its own arrival. An existing stamp is never revised — the point is what the
 * transcript held *then*, not now.
 */
function recordRealtimeArrivalAnchors(slot: SessionSlot): void {
  const anchors = slot.realtimeArrivalAnchors;
  const serverTailId = slot.serverMessages.length > 0
    ? slot.serverMessages[slot.serverMessages.length - 1].id
    : '';

  for (const message of slot.realtimeMessages) {
    if (!anchors.has(message.id)) {
      anchors.set(message.id, serverTailId);
    }
  }

  // Rows retired by a prune or a replacement leave their stamps behind; drop
  // them so a long-lived session's map stays proportional to its live rows.
  if (
    anchors.size > slot.realtimeMessages.length
    || slot.retiredOptimisticUserAnchors.size > slot.realtimeMessages.length
    || slot.provenOptimisticUserAnchors.size > slot.realtimeMessages.length
  ) {
    const liveIds = new Set(slot.realtimeMessages.map((message) => message.id));
    for (const id of anchors.keys()) {
      if (!liveIds.has(id)) {
        anchors.delete(id);
      }
    }
    for (const id of slot.retiredOptimisticUserAnchors.keys()) {
      if (!liveIds.has(id)) {
        slot.retiredOptimisticUserAnchors.delete(id);
      }
    }
    for (const id of slot.provenOptimisticUserAnchors) {
      if (!liveIds.has(id)) {
        slot.provenOptimisticUserAnchors.delete(id);
      }
    }
  }
}

/**
 * Recompute slot.merged only when the input arrays have actually changed
 * (by reference). Returns true if merged was recomputed.
 */
function recomputeMergedIfNeeded(slot: SessionSlot): boolean {
  if (slot.serverMessages === slot._lastServerRef && slot.realtimeMessages === slot._lastRealtimeRef) {
    return false;
  }
  slot._lastServerRef = slot.serverMessages;
  slot._lastRealtimeRef = slot.realtimeMessages;
  recordRealtimeArrivalAnchors(slot);
  slot.merged = computeMerged(
    slot.serverMessages,
    slot.realtimeMessages,
    slot.realtimeArrivalAnchors,
    slot,
  );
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

/**
 * What one server event kind means to the timeline. This table is the single
 * authority on realtime protocol routing — the flush gate, the persistence
 * decision and the state action all come from here, so adding a kind is one
 * row instead of a sweep across handler tables.
 */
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
};

/**
 * Unknown kinds flush and append like any content row: the timeline stays a
 * lossless record of frames it does not yet understand, exactly as it did
 * before this table existed.
 */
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

/**
 * The side effects one frame requires from the handler, extracted by
 * `applyServerEvent`. The store owns what a frame *means*; the handler owns
 * how the app *reacts* (sounds, permission lists, refreshes) — this union is
 * the seam between the two.
 */
export type ServerEventDirective =
  | { effect: 'replay_request'; sessionId: string }
  | { effect: 'recover_stream'; sessionId: string; recoveryId: number }
  | {
      effect: 'chat_subscribed';
      sessionId: string;
      stale: boolean;
      isProcessing: boolean;
      pendingPermissions: unknown[] | null;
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

  // Per-session stream-segment buffers with their 100ms throttle timers, and
  // the per-session reconnect resume seq. Timeline state, store-owned.
  private readonly streamTimers = new Map<string, number>();
  /** Retains the open text segment's body and cross-transport identity until it is finalized. */
  private readonly accumulatedStreams = new Map<string, {
    content: string;
    provider: LLMProvider;
    providerRowKey?: string;
  }>();
  private readonly resumeSeqs = new Map<string, number>();
  // The transport ledger separates server watermarks from successfully applied events.
  private readonly eventReplay = new SessionEventReplay();
  // Observer notifications wait until the event's state and cursor commit.
  private stagedNotifications: Set<string> | null = null;
  /**
   * The replay each session is still receiving after its `chat_subscribed`
   * ack: the watermark its last frame carries, and the timer that gives up on
   * a tail that never comes.
   */
  private readonly replayBacklogs = new Map<string, { untilSeq: number; timer: ReturnType<typeof setTimeout> }>();

  constructor(options: SessionTimelineStoreOptions = {}) {
    this.fetchPage = options.fetchPage ?? requestSessionHistoryPage;
    this.notifyListener = options.notify ?? (() => undefined);
  }

  private notify(sessionId: string): void {
    if (this.replayBacklogs.has(sessionId)) {
      // The backlog's last frame renders everything at once.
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
   * The one entry point for server frames. Applies the frame's timeline state
   * — flush gate, upserts, appends, truncation, stream lifecycle, resume seq,
   * in the order this module's contracts require — and returns the side
   * effects the handler owes the rest of the app. The transport ledger orders
   * sequenced frames and calls onDirective between buffered events. The return
   * value is the first directive; production receivers must use onDirective.
   */
  applyServerEvent(
    msg: ServerEvent,
    options: ApplyServerEventOptions = {},
  ): ServerEventDirective | null {
    const sid = readFrameSessionId(msg) || options.fallbackSessionId || null;
    // A newer ack supersedes whatever backlog the previous one opened.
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

  /**
   * Opens the window of replayed frames a `chat_subscribed` ack announces. A
   * fresh page on a long run receives the whole running turn, frame by frame,
   * each in its own socket task, so a notify per frame was a transcript render
   * per frame. The notify waits for the watermark instead. A stale ack opens
   * nothing: history recovery owns that window.
   */
  private beginReplayBacklog(sessionId: string, ack: ChatSubscribedEvent): void {
    if (!ack.isProcessing || ack.stale || this.getResumeSeq(sessionId) >= ack.lastSeq) {
      return;
    }
    const timer = setTimeout(() => this.endReplayBacklog(sessionId), REPLAY_BACKLOG_TIMEOUT_MS);
    this.replayBacklogs.set(sessionId, { untilSeq: ack.lastSeq, timer });
  }

  /**
   * Closes a backlog with one render for everything it applied. Only the
   * notify was held back: the timeline itself stayed current frame by frame.
   */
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

  private stageEventState(msg: ServerEvent, options: ApplyServerEventOptions, emit: (directive: ServerEventDirective | null) => void): () => void {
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
      this.appendRealtime(sessionId, { id, sessionId, provider: this.slots.get(sessionId)?.realtimeMessages.at(-1)?.provider
        ?? this.slots.get(sessionId)?.serverMessages.at(-1)?.provider ?? provider ?? 'claude',
        timestamp: new Date().toISOString(), kind: 'error', content });
      return;
    }
    const slot = this.slots.get(sessionId);
    if (!slot || !slot.realtimeMessages.some(row => row.id === id)) return;
    slot.realtimeMessages = slot.realtimeMessages.filter(row => row.id !== id);
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  /** A new socket must establish its epoch through a fresh subscription ack. */
  beginConnection(): void { this.eventReplay.beginConnection(); }

  /** The chat subscription carries the namespace of its proven replay cursor. */
  getStreamEpoch(sessionId: string): string | undefined { return this.eventReplay.epoch(sessionId); }

  /** Shared by initial subscription, reconnect and gap recovery. */
  getSubscriptionCursor(sessionId: string) {
    const streamEpoch = this.getStreamEpoch(sessionId);
    const lastSeq = this.getResumeSeq(sessionId);
    return { sessionId, lastSeq, ...(streamEpoch ? { streamEpoch } : {}),
      ...(!streamEpoch && lastSeq === 0 ? { replayScope: 'current_run' as const } : {}) };
  }

  /** Reconnect subscribes cached background conversations as well as the visible one. */
  getKnownSessionIds(): string[] { return [...new Set([...this.slots.keys(), ...this.eventReplay.sessionIds()])]; }

  private closeTransportStream(sessionId: string): void {
    this.flushStream(sessionId);
    this.finalizeStreaming(sessionId);
    // The closed segment remains visible, but a later epoch/recovery segment
    // cannot claim it solely because it was the most recent placeholder.
    const slot = this.slots.get(sessionId);
    if (slot) slot.streamingPlaceholderId = null;
    this.accumulatedStreams.delete(sessionId);
    const timer = this.streamTimers.get(sessionId);
    if (timer !== undefined) clearTimeout(timer);
    this.streamTimers.delete(sessionId);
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
    this.eventReplay.finishRecovery(sessionId, recoveryId,
      (event) => this.stageEventState(event, options, (directive) => { if (directive) options.onDirective?.(directive); }),
      () => options.onDirective?.({ effect: 'replay_request', sessionId }));
    // The held frames were applied by recovery, not through applyServerEvent.
    this.endReplayBacklog(sessionId);
  }

  private applyEventState(msg: ServerEvent, options: ApplyServerEventOptions): ServerEventDirective | null {
    const sid = readFrameSessionId(msg) || options.fallbackSessionId || null;
    const provider = isNormalizedMessageEvent(msg) ? msg.provider ?? options.provider ?? 'claude' : options.provider ?? 'claude';

    // Replay progress first — before any routing (order-sensitive contract).
    const frameSeq = readFrameSeq(msg);
    if (sid && frameSeq !== null && !('streamEpoch' in msg)) {
      this.noteSeq(sid, frameSeq);
    }

    const route = SERVER_EVENT_ROUTES[msg.kind] ?? UNKNOWN_EVENT_ROUTE;
    // Everything the route table dispatches beyond the gateway's own frames is
    // a provider message; narrowing once here is what lets those branches read
    // message fields at all.
    const message = isNormalizedMessageEvent(msg) ? msg : null;
    if (sid && route.flushesStream && !isSubagentStep(message)) {
      // Any content-bearing frame ends the current text segment: once the
      // model moves from prose to a tool call or its next thinking block, the
      // buffered text must finalize as its own message instead of absorbing
      // whatever comes after it. zcode's engine never emits text-boundary
      // events, so without this flush a whole turn's text landed in one
      // streaming bubble.
      //
      // A subagent's step is not the parent model moving on: it is another
      // agent's work, drawn inside its card, arriving on the same stream while
      // the parent may still be writing. Every engine forwards those steps
      // live, so letting them flush cut one reply into a fragment per step —
      // and the reply's own row could adopt only the last fragment, leaving
      // the rest beside it as a duplicate.
      this.flushStream(sid);
    }

    switch (route.action) {
      case 'none':
        return null;

      case 'truncate': {
        // An already-sent message was replaced. Every client watching this
        // session drops the superseded turns before the replacement streams
        // in, so a second tab does not end up showing the question twice.
        if (sid && message && typeof message.anchorId === 'string') {
          this.truncateAt(sid, message.anchorId);
        }
        return null;
      }

      case 'protocolError': {
        if (!sid || !isProtocolErrorEvent(msg)) return null;
        // Surface the failure in the conversation — the run never started (or
        // was rejected), so no `complete` follows.
        this.appendRealtime(sid, {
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
        // Only legacy connections merge the ack watermark into their cursor.
        // The epoch ledger advances through applied events or history recovery.
        if (!('streamEpoch' in msg) && msg.lastSeq > 0) {
          this.noteSeq(sid, msg.lastSeq);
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
        // Flushes the buffered text (finalizing its row when any existed),
        // then closes the synthetic streaming row even when nothing was
        // buffered — finalizeStreaming is a no-op when none exists.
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
        // Terminal state: settle tool cards whose result frame never arrived,
        // so a lost frame cannot leave a card running forever.
        if (sid) {
          this.finalizeRunningTools(sid);
          // The run is the deadline for rows that never got an engine id. The
          // refresh that follows this event is the last chance for a
          // persisted copy to show up; after it, anything still unmatched is
          // retired rather than left duplicating the transcript forever.
          this.getSlot(sid).runEnded = true;
        }
        return {
          effect: 'complete',
          sessionId: sid,
          success: message?.success !== false,
          aborted: message?.aborted === true,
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
          // What the engine is doing with the round, so the caller can tell
          // "waiting for the engine" from "the engine is working on it".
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
        const realtimeBeforePrune = slot.realtimeMessages;
        slot.realtimeMessages = pruneRealtimeSupersededByServer(
          slot.serverMessages,
          slot.realtimeMessages,
          slot,
        );
        this.discardStreamBufferIfPruned(sessionId, realtimeBeforePrune, slot.realtimeMessages);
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
   * Load one older page and prepend it to the server view. A tail-relative
   * offset can shift while the transcript is still growing, so one bounded
   * latest-page reconciliation realigns the cache before the single retry.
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
   * cached suffix. Large turns request a small offset bridge rather than the
   * whole transcript, and the final state is applied atomically.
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
        return { slot, applied: false, changed: false, deferred: false };
      }
    });
  }

  /**
   * The bounded tail reconciliation behind `refreshLatestFromServer`. Every
   * request is finite; Claude/Codex bridge discovery may use more than one
   * bounded chunk because their response `total` omits paginated tool results.
   */
  private async refreshLatestSlotFromServer(
    sessionId: string,
    slot: SessionSlot,
    limit: number,
    canRequest: CanRequestHistory = () => true,
  ): Promise<LatestHistoryRefreshResult> {
    if (!canRequest()) {
      return { applied: false, changed: false, deferred: true };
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

    // A page with no older rows is the complete authoritative transcript. This
    // also removes cached rows after a provider-side truncation.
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
          return { applied: false, changed: false, deferred: true };
        }

        const bridgePage = await this.fetchPage(sessionId, bridgeRequest);
        if (bridgePage.total !== latestPage.total) {
          console.warn(`[SessionStore] History changed while bridging ${sessionId}; retaining cached suffix.`);
          return { applied: false, changed: false, deferred: false };
        }
        if (bridgePage.messages.length === 0) break;

        const bridgeMerge = mergeOlderServerPage(fetchedWindow, bridgePage.messages);
        if (
          bridgeMerge.overlapLength > 0
          || !olderPagePrecedesCachedHistory(bridgePage.messages, fetchedWindow)
        ) {
          console.warn(`[SessionStore] History shifted while bridging ${sessionId}; retaining cached suffix.`);
          return { applied: false, changed: false, deferred: false };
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
      console.warn(`[SessionStore] Could not bridge latest history for ${sessionId}; retaining cached suffix.`);
      return { applied: false, changed, deferred: false };
    }

    // Content-level bail-out: an identical refresh (byte-equal rows, same
    // pagination metadata, no realtime rows to prune) keeps the cached array
    // identity so the merged recompute and consumer re-renders are skipped.
    // Trailing `session_upserted` frames after a finished run used to trigger
    // several of these no-op refreshes in a row. The prune is computed first:
    // realtime rows that a delayed ws replay appended after the server already
    // persisted them must still be superseded here.
    const prunedRealtimeMessages = pruneRealtimeSupersededByServer(
      nextServerMessages,
      slot.realtimeMessages,
      slot,
    );
    if (
      nextServerMessages.length === previousServerMessages.length
      && latestPage.total === previousTotal
      && nextHasMore === previousHasMore
      && prunedRealtimeMessages.length === slot.realtimeMessages.length
      && nextServerMessages.every((row, index) => normalizedRowsEquivalent(previousServerMessages[index], row))
    ) {
      slot.fetchedAt = Date.now();
      return { applied: true, changed, deferred: false };
    }

    slot.serverMessages = nextServerMessages;
    slot.total = latestPage.total;
    slot.offset = nextServerMessages.length;
    slot.hasMore = nextHasMore;
    slot.fetchedAt = Date.now();
    this.discardStreamBufferIfPruned(sessionId, slot.realtimeMessages, prunedRealtimeMessages);
    slot.realtimeMessages = prunedRealtimeMessages;
    recomputeMergedIfNeeded(slot);

    return { applied: true, changed: true, deferred: false };
  }

  /**
   * Append a realtime (WebSocket) message to the correct session slot.
   * This works regardless of which session is actively viewed.
   */
  appendRealtime(sessionId: string, msg: NormalizedMessage): void {
    // A frame with no id is not a renderable timeline row — gateway frames
    // such as `session_removed` carry only their own payload. Admitting one
    // made every later recompute throw in the optimistic-echo pass.
    if (typeof msg.id !== 'string' || msg.id.length === 0) {
      return;
    }
    const slot = this.getSlot(sessionId);
    const message =
      msg.sessionId === sessionId
        ? msg
        : { ...msg, sessionId };

    // An optimistic prompt records the transcript's last row at send time.
    // Everything persisted after that row is newer than the prompt, so the
    // first user row past it is the prompt's own copy — settled without a
    // clock, a row count, or a look at what the prompt says.
    if (isOptimisticPromptRow(message) && !slot.pendingPrompts.has(message.id)) {
      slot.pendingPrompts.set(message.id, {
        afterRowId: slot.serverMessages.length > 0
          ? slot.serverMessages[slot.serverMessages.length - 1].id
          : null,
      });
      slot.runEnded = false;
    }

    let updated = this.replaceRealtimeRowById(slot, message)
      ?? this.adoptEngineRow(slot, message)
      ?? [...slot.realtimeMessages, message];
    if (updated.length > MAX_REALTIME_MESSAGES) {
      updated = updated.slice(-MAX_REALTIME_MESSAGES);
    }
    slot.realtimeMessages = updated;
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  /**
   * Replaces a realtime row an engine has already named, or returns null when
   * this row is new.
   *
   * A transcript row's id is derived from the engine's own record, so two
   * frames carrying one id are one row — the second is the first grown or
   * corrected. Realtime frames were previously only reconciled against
   * *history* by id and appended against each other, so an engine that
   * reported one reply as it was written put every partial in the transcript
   * as its own message. Ids minted per frame (`vol_…`) are excluded: they
   * promise nothing across frames.
   *
   * The original timestamp is kept, because it is where the row belongs
   * relative to the tools around it — a later frame must not reorder it.
   */
  private replaceRealtimeRowById(
    slot: SessionSlot,
    message: NormalizedMessage,
  ): NormalizedMessage[] | null {
    if (isVolatileMessageId(message.id)) {
      return null;
    }
    const index = slot.realtimeMessages.findIndex((row) => row.id === message.id);
    if (index < 0) {
      return null;
    }
    const next = [...slot.realtimeMessages];
    next[index] = { ...message, timestamp: slot.realtimeMessages[index].timestamp };
    return next;
  }

  /**
   * Lets an arriving engine row take the place of the client-side stand-in it
   * makes obsolete, or returns null when it replaces nothing.
   *
   * Two rows in the timeline are written by the client because the engine has
   * not named them yet: the text of a segment still streaming, and the prompt
   * the user just sent. Both are stand-ins for a row the engine will name.
   * When that row arrives it is swapped in, keeping the stand-in's position
   * and start time, so the transcript carries the engine's identity from then
   * on. Without the swap the stand-in and the persisted copy are two rows
   * that only a text comparison could relate — which is how a message came to
   * be rendered twice.
   */
  private adoptEngineRow(
    slot: SessionSlot,
    message: NormalizedMessage,
  ): NormalizedMessage[] | null {
    // Both stand-ins hold the parent session's rows; a subagent's row is drawn
    // in its card and stands in for neither.
    if (message.kind !== 'text' || isSubagentStep(message)) {
      return null;
    }

    if (message.role === 'assistant' && slot.streamingPlaceholderId !== null) {
      const index = slot.realtimeMessages.findIndex(
        (row) => row.id === slot.streamingPlaceholderId,
      );
      slot.streamingPlaceholderId = null;
      if (index < 0) {
        return null;
      }
      const next = [...slot.realtimeMessages];
      // The placeholder's timestamp is when the segment started streaming,
      // which is where the reply belongs relative to the tools that followed.
      next[index] = { ...message, timestamp: slot.realtimeMessages[index].timestamp };
      return next;
    }

    // Some engines echo the prompt back on the live stream (codex does, claude
    // does not). The echo is the engine's own row for the send the optimistic
    // prompt stands in for, so it takes that row's place rather than being
    // appended beside it.
    if (message.role === 'user' && !message.id.startsWith('local_')) {
      const index = slot.realtimeMessages.findIndex(
        (row) => isOptimisticPromptRow(row) && !slot.retiredOptimisticUserAnchors.has(row.id),
      );
      if (index < 0) {
        return null;
      }
      const standIn = slot.realtimeMessages[index];
      const next = [...slot.realtimeMessages];
      next[index] = { ...message, timestamp: standIn.timestamp };
      slot.pendingPrompts.delete(standIn.id);
      return next;
    }

    return null;
  }

  /**
   * Ingest a realtime `thinking` frame. Frames sharing one message id belong
   * to the same reasoning block (zcode emits per-delta frames with a stable
   * block id; other providers emit one frame per block), so a matching row
   * receives the frame's content instead of the frame becoming its own
   * transcript entry.
   */
  private upsertThinkingDelta(sessionId: string, msg: NormalizedMessage): void {
    const slot = this.getSlot(sessionId);
    const normalizedMessage =
      msg.sessionId === sessionId
        ? msg
        : { ...msg, sessionId };
    slot.realtimeMessages = upsertThinkingRow(slot.realtimeMessages, normalizedMessage);
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  /**
   * Ingest a realtime tool_use frame. Frames sharing one toolId are snapshots
   * of the same call (zcode streams arguments into the announced card), so the
   * matching row is updated in place; see upsertToolUseRow.
   */
  private upsertToolUse(sessionId: string, msg: NormalizedMessage): void {
    const slot = this.getSlot(sessionId);
    const normalizedMessage =
      msg.sessionId === sessionId
        ? msg
        : { ...msg, sessionId };
    slot.realtimeMessages = upsertToolUseRow(slot.realtimeMessages, normalizedMessage);
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  /** Whether the session's data is stale (older than the threshold). */
  isStale(sessionId: string): boolean {
    const slot = this.slots.get(sessionId);
    if (!slot) return true;
    return Date.now() - slot.fetchedAt > STALE_THRESHOLD_MS;
  }

  /**
   * Update or create the session's streaming message (accumulated text so
   * far) under a well-known id, so subsequent calls replace the same row.
   *
   * The row's timestamp anchors to when the segment *started* streaming and
   * never refreshes afterwards: the finalized text must sort ahead of the
   * tool calls the model makes after writing it, not drift to the last
   * update and get pushed below them.
   */
  private updateStreaming(
    sessionId: string,
    accumulatedStream: { content: string; provider: LLMProvider; providerRowKey?: string },
  ): void {
    const slot = this.getSlot(sessionId);
    const streamId = `__streaming_${sessionId}`;
    const existing = slot.realtimeMessages.find((m) => m.id === streamId);
    const msg: NormalizedMessage = {
      id: streamId,
      sessionId,
      timestamp: existing?.timestamp ?? new Date().toISOString(),
      provider: accumulatedStream.provider,
      kind: 'stream_delta',
      content: accumulatedStream.content,
      providerRowKey: accumulatedStream.providerRowKey,
    };
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = msg;
    } else {
      slot.realtimeMessages = [...slot.realtimeMessages, msg];
    }
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  /**
   * Closes the streamed segment: the accumulating `__streaming_` row becomes
   * a placeholder assistant row that holds the text until the engine's own
   * row for that segment arrives and takes its place. A no-op when no
   * streaming row exists.
   */
  private finalizeStreaming(sessionId: string): void {
    const slot = this.slots.get(sessionId);
    if (!slot) return;
    const streamId = `__streaming_${sessionId}`;
    const idx = slot.realtimeMessages.findIndex(m => m.id === streamId);
    if (idx >= 0) {
      const stream = slot.realtimeMessages[idx];
      slot.streamedSegmentCount += 1;
      const placeholderId = buildStreamedTextPlaceholderId(sessionId, slot.streamedSegmentCount);
      slot.realtimeMessages = [...slot.realtimeMessages];
      slot.realtimeMessages[idx] = {
        ...stream,
        id: placeholderId,
        kind: 'text',
        role: 'assistant',
      };
      slot.streamingPlaceholderId = placeholderId;
      recomputeMergedIfNeeded(slot);
      this.notify(sessionId);
    }
  }

  /**
   * Settles every tool_use row whose `tool_result` frame never arrived.
   *
   * A run's `complete` frame is the terminal state — by then every tool call
   * has been resolved engine-side, so a still-unpaired card can only mean the
   * result frame was lost or the engine settles its tools in one batch at
   * step end (zcode's parallel steps do exactly that). Without this, such a
   * card renders as "running" forever.
   *
   * Each unpaired card gets a synthetic `tool_result` row appended, which the
   * renderer's per-toolId attachment treats like any result. A genuine late
   * result frame is ordered after the synthetic row, so the attachment map's
   * last-write-wins keeps the real content.
   */
  private finalizeRunningTools(sessionId: string): void {
    const slot = this.slots.get(sessionId);
    if (!slot) return;

    const settledToolIds = new Set(
      slot.realtimeMessages
        .filter((m) => m.kind === 'tool_result')
        .map((m) => m.toolId ?? ''),
    );
    const unpaired = new Map<string, NormalizedMessage>();
    for (const row of slot.realtimeMessages) {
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
    slot.realtimeMessages = [...slot.realtimeMessages, ...synthetic];
    recomputeMergedIfNeeded(slot);
    this.notify(sessionId);
  }

  /**
   * Buffers one `stream_delta` text fragment and (re)arms the session's 100ms
   * throttle that pushes the accumulated text into its `__streaming_` row.
   * Consumer: `applyServerEvent`'s stream_delta route.
   */
  private appendStreamDelta(
    sessionId: string,
    message: NormalizedMessage,
    fallbackProvider: LLMProvider,
  ): void {
    const text = message.content || '';
    const existing = this.accumulatedStreams.get(sessionId);
    if (
      existing
      && existing.providerRowKey !== message.providerRowKey
      && Boolean(existing.providerRowKey || message.providerRowKey)
    ) {
      // A stable identity must cover the whole buffered segment. Close the
      // current segment when the provider changes keys or crosses between a
      // keyed row and an unkeyed stdout/notice frame; otherwise unrelated text
      // inherits a key and prevents the persisted answer from reconciling.
      this.flushStream(sessionId);
    }

    const current = this.accumulatedStreams.get(sessionId);
    this.accumulatedStreams.set(sessionId, {
      content: (current?.content ?? '') + text,
      provider: message.provider ?? current?.provider ?? fallbackProvider,
      providerRowKey: message.providerRowKey ?? current?.providerRowKey,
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

  /**
   * Drops the session's pending stream buffer and throttle timer when a
   * refresh pruned the streaming row as a transcript echo. The server now owns
   * that text, so the buffer must die with its row: a later flush (replayed
   * `stream_end`, a content frame) would otherwise re-append the stale
   * accumulated text as a brand-new bubble — the duplicate reply seen after
   * leaving the PWA mid-stream and coming back.
   */
  private discardStreamBufferIfPruned(
    sessionId: string,
    realtimeBefore: NormalizedMessage[],
    realtimeAfter: NormalizedMessage[],
  ): void {
    const streamId = `__streaming_${sessionId}`;
    if (!realtimeBefore.some((message) => message.id === streamId)) {
      return;
    }
    if (realtimeAfter.some((message) => message.id === streamId)) {
      return;
    }
    const timer = this.streamTimers.get(sessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.streamTimers.delete(sessionId);
    }
    this.accumulatedStreams.delete(sessionId);
  }

  /**
   * Drains the session's buffered stream text into its `__streaming_` row and
   * finalizes that row as a regular assistant text message. A no-op when
   * nothing was buffered (the timer, if armed, is still cancelled). Consumer:
   * `applyServerEvent`'s flush gate, stream_end and complete routes.
   */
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

  /**
   * Records the highest live `seq` observed for the session. Consumers:
   * `applyServerEvent` writes it on every sequenced frame and merges the
   * `chat_subscribed` ack's authoritative watermark; `chat.subscribe` sends
   * `getResumeSeq` as `lastSeq` so the server replays only the events this
   * client actually missed.
   */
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
   * session selected) — a fresh view must not inherit stale fragments.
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
   * an already-sent message, plus the live rows that belonged to the replaced
   * turn. The optimistic replacement echo survives, re-anchored on the last
   * surviving persisted row so it retires against its own copy and not one of
   * the turns the edit removed.
   */
  private truncateAt(sessionId: string, anchorId: string): void {
    const slot = this.slots.get(sessionId);
    if (!slot) return;

    const cutIndex = slot.serverMessages.findIndex(
      (message) => message.transcriptAnchorId === anchorId,
    );
    if (cutIndex < 0) return;

    slot.serverMessages = slot.serverMessages.slice(0, cutIndex);
    const replacements = slot.realtimeMessages.filter(
      (message) => message.replacesAnchorId === anchorId,
    );
    const survivingTail = slot.serverMessages[slot.serverMessages.length - 1];
    slot.pendingPrompts.clear();
    slot.retiredOptimisticUserAnchors.clear();
    slot.provenOptimisticUserAnchors.clear();
    slot.realtimeMessages = replacements.length > 0
      ? [replacements[replacements.length - 1]]
      : [];
    // The replacement prompt is newer than everything the cut left behind, so
    // it anchors on the surviving tail rather than the row it replaced.
    const replacement = slot.realtimeMessages[0];
    if (replacement && isOptimisticPromptRow(replacement)) {
      slot.pendingPrompts.set(replacement.id, { afterRowId: survivingTail?.id ?? null });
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

  private setBackgroundState(sid: string, tasks: ActiveBackgroundTask[], pending: unknown, canInterrupt: unknown, queuesInput: unknown): void {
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
