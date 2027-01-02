import { randomUUID } from 'node:crypto';
import path from 'node:path';

import { botsDb, projectsDb, scheduledJobsDb, sessionsDb, sessionWorkDb } from '@/modules/database/index.js';
import { broadcastSessionRemoved, broadcastSessionUpserted, chatRunRegistry } from '@/modules/websocket/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { providerRuntimeService } from '@/modules/providers/services/provider-runtime.service.js';
import { listBusyClaudeCliSessions } from '@/modules/providers/services/claude-cli-liveness.service.js';
import { providerCapabilitiesService } from '@/modules/providers/services/provider-capabilities.service.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import {
  getReportedClaudeContextWindow,
  rememberClaudeContextWindow,
} from '@/modules/providers/services/claude-usage.js';
import type {
  BackgroundTaskSummary,
  ClearedContextSegment,
  FetchHistoryOptions,
  FetchHistoryResult,
  ImPlatform,
  ImSessionPlatformLookup,
  LLMProvider,
  NormalizedMessage,
  SessionForkAncestor,
  SessionInterruption,
  SubagentTimelineSource,
  WorkflowAgentActivity,
} from '@/shared/types.js';
import {
  AppError,
  assertProviderNotRetired,
  createNormalizedMessage,
  normalizeProjectPath,
  readBotProfileProposal,
  removePathIfExists,
  sliceTailPage,
} from '@/shared/utils.js';
import { stripBotContextEnvelopeText } from '@/shared/bot-context-envelope.js';

/**
 * Optional composition-root hook notified when a session's active context is
 * cleared (`/clear`) or the session is archived/deleted, so consumer modules
 * (such as Bots) can revoke per-session MCP credentials and bump generation
 * without reverse imports into `providers`.
 */
export type SessionInvalidationHook = (
  sessionId: string,
  reason: 'cleared' | 'archived' | 'deleted',
) => void;

let sessionInvalidationHook: SessionInvalidationHook | null = null;

/**
 * Registers (or clears with `null`) the session invalidation hook.
 * Consumed by `server/index.ts` and tests.
 */
export function setSessionInvalidationHook(hook: SessionInvalidationHook | null): void {
  sessionInvalidationHook = hook;
}

/**
 * Optional composition-root lookup resolving the IM platform each session is
 * bound to through an active IM conversation, so session list payloads can
 * label their origin channel without reverse-importing `im-channels`. Shared
 * by this service (recent conversations) and the projects sessions fetch
 * service, which reads it through `getImSessionPlatformLookup`.
 */
let imSessionPlatformLookup: ImSessionPlatformLookup | null = null;

/**
 * Registers (or clears with `null`) the IM session platform lookup.
 * Consumed by `server/index.ts` and tests.
 */
export function setImSessionPlatformLookup(hook: ImSessionPlatformLookup | null): void {
  imSessionPlatformLookup = hook;
}

/**
 * Reads the registered IM session platform lookup, or `null` before the
 * composition root has wired one (e.g. isolated tests).
 * Consumed by the projects sessions fetch service and websocket session-upsert broadcast.
 */
export function getImSessionPlatformLookup(): ImSessionPlatformLookup | null {
  return imSessionPlatformLookup;
}

/**
 * Notifies the registered composition-root invalidation hook.
 * Consumed internally by `sessions.service.ts` and `sessions-auto-archive.service.ts`.
 */
export function notifySessionInvalidated(
  sessionId: string,
  reason: 'cleared' | 'archived' | 'deleted',
): void {
  sessionInvalidationHook?.(sessionId, reason);
}

/**
 * One session the running-sessions poll reports as busy.
 *
 * A chat run in progress is listed as before. A session whose turn has ended
 * but whose engine still works in it — background tasks, or a report turn the
 * engine started on its own — is listed with `background: true`: the composer
 * stays usable (the runtime accepts a new turn while the work runs). There is
 * no run to abort, so `canInterrupt` is what the runtime's
 * `backgroundTasks.canInterrupt` says `chat.abort` can still stop (false when
 * the runtime does not say); a task is stopped by id through `chat.stop-task`.
 * `tasks` rides along on both kinds whenever the session has any.
 *
 * A turn driven outside CloudCLI — the Claude CLI in the Shell view, or a
 * terminal the user opened themselves — is listed the same way, with
 * `canInterrupt: false` because there is no run here to abort, and a
 * `statusText` saying where the work is happening.
 */
type RunningSessionEntry = {
  sessionId: string;
  provider: LLMProvider;
  startedAt: number;
  lastSeq: number;
  background?: true;
  canInterrupt?: boolean;
  statusText?: string;
  tasks?: BackgroundTaskSummary[];
  /**
   * The round was submitted and the engine has not started its turn yet, so
   * the conversation is waiting for the engine rather than working.
   */
  queued?: boolean;
  /** The engine is running a turn of its own, such as a background report. */
  reporting?: boolean;
};

type CreateAppSessionResult = {
  sessionId: string;
  provider: LLMProvider;
  projectPath: string;
  sessionName: string;
};

type ArchivedSessionListItem = {
  sessionId: string;
  provider: LLMProvider;
  projectId: string | null;
  projectPath: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isProjectArchived: boolean;
  /** Owning project Bot id when this session belongs to a Bot; null for plain sessions. */
  botId: string | null;
};

type RecentSessionListItem = Pick<
  ArchivedSessionListItem,
  'sessionId' | 'provider' | 'projectId' | 'projectDisplayName' | 'sessionTitle' | 'lastActivity' | 'botId'
> & {
  /** True when the user pinned the session. */
  isPinned: boolean;
  /** IM platform bound through an active IM conversation; null for non-IM sessions. */
  imChannelType: ImPlatform | null;
  /** Scheduled job this session belongs to (bound `reuse` target or a run's session); null otherwise. */
  scheduledJobId: string | null;
};

type PinnedSessionListItem = RecentSessionListItem & {
  /** Canonical app id of the fork source; null for unrelated sessions. */
  forkedFromSessionId: string | null;
  /** Ancestor context so Projects can attach pinned forks outside the loaded page. */
  forkAncestors: SessionForkAncestor[];
};

type RecentSessionsPage = {
  conversations: RecentSessionListItem[];
  total: number;
  hasMore: boolean;
};

type SessionDetails = {
  /** Canonical app-facing session id (may differ from the looked-up id when a provider-native id was given). */
  sessionId: string;
  provider: LLMProvider;
  summary: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isArchived: boolean;
  /** Owning project Bot id when this session belongs to a Bot; null for plain sessions. */
  botId: string | null;
  project: {
    projectId: string;
    path: string;
    fullPath: string;
    displayName: string;
    isStarred: boolean;
    isArchived: boolean;
  } | null;
};

// Room a name may take, counted in the columns of a fixed-width font. A
// Chinese, Japanese or Korean character takes two, so the limit is twenty of
// those or forty Latin letters: about the same room on screen either way.
const MAX_CLOUDCLI_SESSION_NAME_COLUMNS = 40;
// What takes two columns: the East Asian wide and fullwidth ranges (with the
// kana, Tangut and Nushu blocks beyond the basic plane), pictographs, flags
// (a pair of regional indicators) and keycaps (a digit with U+20E3).
const WIDE_CHARACTER_PATTERN =
  /[\u1100-\u115F\u2E80-\uA4CF\uA960-\uA97F\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6\u{16FE0}-\u{18CFF}\u{1AFF0}-\u{1B2FF}\u{1F200}-\u{1F2FF}\u{20000}-\u{3FFFD}]|\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20E3/u;
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
// No name needs more text than this. Forty columns are at most forty
// characters, and even a family emoji is under thirty code units.
const MAX_MEASURED_WORD_LENGTH = 2_000;

/**
 * The start of `text` that fits in `maxColumns`, cut between graphemes so an
 * emoji or a flag is never split. Stops early so multi-megabyte pastes do not
 * stall session creation.
 */
function fitTextToColumns(text: string, maxColumns: number): { fitted: string; isWhole: boolean } {
  const isShortened = text.length > MAX_MEASURED_WORD_LENGTH;
  const measured = isShortened ? text.slice(0, MAX_MEASURED_WORD_LENGTH) : text;

  let columns = 0;
  let lastCharacterStart = 0;
  for (const { segment, index } of graphemeSegmenter.segment(measured)) {
    const characterColumns = WIDE_CHARACTER_PATTERN.test(segment) ? 2 : 1;
    if (columns + characterColumns > maxColumns) {
      return { fitted: measured.slice(0, index), isWhole: false };
    }
    columns += characterColumns;
    lastCharacterStart = index;
  }

  if (!isShortened) {
    return { fitted: text, isWhole: true };
  }
  // Everything measured fits, so the last grapheme may have been cut inside
  // the slice boundary; drop it rather than emitting a broken sequence.
  return { fitted: measured.slice(0, lastCharacterStart), isWhole: false };
}

/**
 * How long a `clientRequestId` keeps pointing at the session it allocated.
 *
 * Long enough to absorb every duplicate that a single user action can produce
 * (double click, retried fetch, a second tab replaying the same submit), short
 * enough that the map stays a handful of entries.
 */
const CREATE_SESSION_IDEMPOTENCY_TTL_MS = 5 * 60 * 1000;

/**
 * Sessions already allocated for a `clientRequestId`, keyed by that id.
 *
 * The composer cannot allocate a session id itself (the id must be
 * database-backed before the first `chat.send`), so a send that is submitted
 * twice would otherwise open two conversations for one message. The client
 * stamps one id per submit attempt and this map turns every repeat of that
 * attempt into the same answer.
 */
const createdSessionsByClientRequestId = new Map<string, { result: CreateAppSessionResult; expiresAt: number }>();

function readIdempotentSession(clientRequestId: string, now: number): CreateAppSessionResult | null {
  const recorded = createdSessionsByClientRequestId.get(clientRequestId);
  if (!recorded) {
    return null;
  }
  if (recorded.expiresAt <= now) {
    createdSessionsByClientRequestId.delete(clientRequestId);
    return null;
  }
  // The recorded session can be deleted inside the TTL window; replaying a row
  // that no longer exists would send the user to a dead conversation, so the
  // request falls through and allocates a fresh one.
  if (!sessionsDb.getSessionById(recorded.result.sessionId)) {
    createdSessionsByClientRequestId.delete(clientRequestId);
    return null;
  }
  return recorded.result;
}

function rememberIdempotentSession(clientRequestId: string, result: CreateAppSessionResult, now: number): void {
  // Expired entries are dropped on write so the map never outgrows the
  // requests actually in flight; there is no separate sweep timer.
  for (const [key, recorded] of createdSessionsByClientRequestId) {
    if (recorded.expiresAt <= now) {
      createdSessionsByClientRequestId.delete(key);
    }
  }
  createdSessionsByClientRequestId.set(clientRequestId, {
    result,
    expiresAt: now + CREATE_SESSION_IDEMPOTENCY_TTL_MS,
  });
}

/**
 * Derives the initial session name from the first message: the first sentence
 * (first line when it has no terminator), capped in length. Word-splitting is
 * not usable here — Chinese text has no spaces, so the old word-based rule
 * turned a whole message into the title.
 */
function buildCloudCliSessionName(initialMessage: string): string {
  const cleaned = stripBotContextEnvelopeText(initialMessage);
  const firstLine = cleaned
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? '';
  // Leading terminators describe nothing ("？？？为什么崩" is about the crash),
  // and would otherwise cut the first sentence to nothing. The Latin period is
  // left out on purpose: "1." and "e.g." would otherwise gut the name.
  const stripped = firstLine.replace(/^[。？！；?!;\s]+/, '');
  const [firstSentence] = (stripped || firstLine).split(/[。？！；?!;]/);
  const sentence = (firstSentence ?? '').trim();
  if (!sentence) {
    return 'Untitled Session';
  }
  if (fitTextToColumns(sentence, MAX_CLOUDCLI_SESSION_NAME_COLUMNS).isWhole) {
    return sentence;
  }
  // The ellipsis occupies one column itself.
  return `${fitTextToColumns(sentence, MAX_CLOUDCLI_SESSION_NAME_COLUMNS - 1).fitted}…`;
}

/**
 * Removes provider-native files and storage records when a session is hard-deleted.
 */
async function cleanupProviderNativeSession(session: {
  session_id: string;
  provider: string;
  provider_session_id: string | null;
  jsonl_path: string | null;
  project_path: string | null;
}): Promise<boolean> {
  let removed = false;
  const nativeSessionId = session.provider_session_id || session.session_id;

  try {
    const provider = providerRegistry.resolveProvider(session.provider);
    if (provider.sessions.cleanupSession) {
      removed = await provider.sessions.cleanupSession(nativeSessionId, session.jsonl_path);
    } else if (session.jsonl_path) {
      removed = await removePathIfExists(session.jsonl_path);
    }
  } catch {
    if (session.jsonl_path) {
      removed = await removePathIfExists(session.jsonl_path);
    }
  }

  return removed;
}

/**
 * Cleans up provider-native storage (transcripts, brain directories, summary DB rows)
 * for an entire project path when a project is permanently deleted.
 */
async function cleanupProviderProjectStorage(projectPath: string): Promise<void> {
  const normalizedPath = normalizeProjectPath(projectPath);
  if (!normalizedPath || normalizedPath === path.parse(normalizedPath).root) {
    return;
  }

  const providers = providerRegistry.listProviders();
  for (const provider of providers) {
    try {
      if (provider.sessions.cleanupProjectStorage) {
        await provider.sessions.cleanupProjectStorage(normalizedPath);
      }
    } catch (err) {
      console.warn(`[SessionsService] Failed to clean up ${provider.id} project storage:`, err);
    }
  }
}

/**
 * Archive rows need a stable project label even when the owning project is not
 * part of the active sidebar payload. This lightweight resolver keeps the
 * archive API self-contained while still matching the project's stored display
 * name when one exists.
 */
function resolveProjectDisplayName(
  projectPath: string | null,
  customProjectName: string | null | undefined,
): string {
  const trimmedCustomName = typeof customProjectName === 'string' ? customProjectName.trim() : '';
  if (trimmedCustomName.length > 0) {
    return trimmedCustomName;
  }

  if (!projectPath) {
    return 'Unknown Project';
  }

  return path.basename(projectPath) || projectPath;
}

/**
 * Archives or permanently deletes a session whose work is over.
 *
 * The caller has already closed the admission and checked that nothing is
 * running, so this only performs the action and reports it.
 */
async function archiveOrDeleteResolvedSession(
  session: {
    session_id: string;
    provider: string;
    provider_session_id: string | null;
    jsonl_path: string | null;
    project_path: string | null;
  },
  resolvedSessionId: string,
  options: { force?: boolean; deletedFromDisk?: boolean },
): Promise<{ sessionId: string; action: 'archived' | 'deleted'; deletedFromDisk: boolean }> {
  if (!options.force) {
    sessionsDb.updateSessionIsArchived(resolvedSessionId, true);
    // The initiating client cleans up its own list; the broadcast is for the
    // other connected clients (idempotent for the initiator).
    broadcastSessionRemoved([resolvedSessionId]);
    return {
      sessionId: resolvedSessionId,
      action: 'archived',
      deletedFromDisk: false,
    };
  }

  assertProviderNotRetired(session.provider);
  let removedFromDisk = false;
  if (options.deletedFromDisk) {
    removedFromDisk = await cleanupProviderNativeSession(session);
    // Every native conversation and transcript the app session has lived in,
    // not just the one the row points at now: editing a message or clearing
    // context moves the session onto a new native id and leaves earlier stores
    // behind. Cleaning them through the provider's cleanupSession before
    // clearing `superseded_provider_sessions` prevents SQLite/native
    // synchronizers from resurrecting deleted pre-edit conversations.
    for (const superseded of sessionsDb.getSupersededProviderSessions(resolvedSessionId)) {
      removedFromDisk = (await cleanupProviderNativeSession({
        session_id: resolvedSessionId,
        provider: superseded.provider,
        provider_session_id: superseded.providerSessionId,
        jsonl_path: superseded.jsonlPath,
        project_path: session.project_path,
      })) || removedFromDisk;
      if (superseded.jsonlPath) {
        removedFromDisk = (await removePathIfExists(superseded.jsonlPath)) || removedFromDisk;
      }
    }
    if (session.jsonl_path) {
      removedFromDisk = (await removePathIfExists(session.jsonl_path)) || removedFromDisk;
    }
  }

  sessionsDb.clearSupersededProviderSessions(resolvedSessionId);
  const deleted = sessionsDb.deleteSessionById(resolvedSessionId);
  if (!deleted) {
    throw new AppError(`Session "${resolvedSessionId}" was not found.`, {
      code: 'SESSION_NOT_FOUND',
      statusCode: 404,
    });
  }

  broadcastSessionRemoved([resolvedSessionId]);
  return {
    sessionId: resolvedSessionId,
    action: 'deleted',
    deletedFromDisk: removedFromDisk,
  };
}

/**
 * Application service for provider-backed session message operations.
 *
 * Callers pass a provider id and this service resolves the concrete provider
 * class, keeping normalization/history call sites decoupled from implementation
 * file layout.
 */
/**
 * Reads one earlier part of a conversation — a provider transcript the
 * session's context was cleared off — as the rows shown above the marker.
 *
 * The part never changes again, so it is cached under a key of its own next
 * to the session's live transcript. Its rows lose their transcript anchors:
 * an anchor is what "edit this message" and "fork from here" address, and
 * neither can reach a transcript the session no longer runs on.
 */
async function readClearedContextSegment(
  sessionId: string,
  provider: LLMProvider,
  projectPath: string,
  segment: ClearedContextSegment,
) {
  const providerSessions = providerRegistry.resolveHistoryReader(provider);
  const loadFull = () => providerSessions.fetchHistory(sessionId, {
    limit: null,
    offset: 0,
    projectPath,
    providerSessionId: segment.providerSessionId,
    transcriptPath: segment.jsonlPath ?? undefined,
    deferSubagentTimelines: true,
  });

  // Claude needs the indexed path. Codex and Antigravity can also
  // locate an unindexed segment by its native id.
  const full = provider === 'claude' && !segment.jsonlPath
    ? null
    : await sessionHistoryCache.getFullHistory({
      sessionId: `${sessionId}\u0000${segment.providerSessionId}`,
      transcriptPath: segment.jsonlPath,
      loadFull,
    }) ?? await loadFull();

  const rows = full?.messages ?? [];
  const marker = createNormalizedMessage({
    id: `context_cleared_${segment.providerSessionId}`,
    sessionId,
    timestamp: segment.clearedAt,
    provider,
    kind: 'text',
    role: 'assistant',
    content: 'Context cleared',
    contextCleared: true,
  });
  return {
    size: rows.length + 1,
    source: {
      sessionId,
      providerSessionId: segment.providerSessionId,
      transcriptPath: segment.jsonlPath,
    } satisfies SubagentTimelineSource,
    at: (i: number) => i === rows.length ? marker : {
      ...rows[i],
      sessionId,
      // Ordinals restart in each Codex/Antigravity transcript; old anchors aren't editable.
      id: provider === 'codex' || provider === 'antigravity' ? `${segment.providerSessionId}:${rows[i].id}` : rows[i].id,
      transcriptAnchorId: undefined,
    },
  };
}

/**
 * Adds spawned agents' timelines to the rows actually being sent so long
 * sessions do not read every subagent transcript for a single page.
 */
async function attachSubagentTimelines(
  provider: LLMProvider,
  messages: NormalizedMessage[],
  source: SubagentTimelineSource,
): Promise<NormalizedMessage[]> {
  const providerSessions = providerRegistry.resolveHistoryReader(provider);
  return await providerSessions.attachSubagentTimelines?.(messages, source) ?? messages;
}

/** The row that says a server restart cut the session's work off. */
function createInterruptionNotice(
  { id, interruptedAt, certain }: SessionInterruption,
  sessionId: string,
  provider: LLMProvider,
): NormalizedMessage {
  return createNormalizedMessage({
    // Stable across reads, so the client can tell it already has this row.
    id: `server_restart_${id}`,
    sessionId,
    timestamp: interruptedAt,
    provider,
    kind: 'task_notification',
    status: 'interrupted',
    ...(certain ? {
      summary: 'The server restarted and interrupted the work in progress. Send a message to continue.',
      summaryKey: 'taskNotices.serverRestarted',
    } : {
      summary: 'The server restarted. Background work may have been interrupted. Send a message to continue.',
      summaryKey: 'taskNotices.serverRestartedUncertain',
    }),
  });
}

/**
 * Reads one page of a provider's history with a notice wherever a server
 * restart cut the session's work off. The engine's transcript just ends there,
 * which reads as the session having stopped by itself.
 *
 * `limit` and `offset` count the notices as rows. A provider row sits at most
 * one place further back per notice, so the page is cut from a provider window
 * that is only that much larger, never from the whole history.
 *
 * A notice with nothing before it is left out: the work it is about belongs to
 * a cleared context or an edited-away part. Only a page that reaches the start
 * of the history can tell, so until then `total` still counts it.
 */
async function readPageWithInterruptions(
  readProviderPage: (limit: number | null, offset: number) => Promise<FetchHistoryResult>,
  interruptions: SessionInterruption[],
  sessionId: string,
  provider: LLMProvider,
  limit: number | null,
  offset: number,
): Promise<FetchHistoryResult> {
  const windowOffset = Math.max(0, offset - interruptions.length);
  const window = await readProviderPage(limit === null ? null : offset + limit - windowOffset, windowOffset);

  const messages = [...window.messages];
  let newerThanWindow = 0;
  let leftOut = 0;
  for (const interruption of interruptions) {
    const next = messages.findIndex((message) => Date.parse(message.timestamp) > Date.parse(interruption.interruptedAt));
    const position = next === -1 ? messages.length : next;
    if (next === -1 && windowOffset > 0) {
      newerThanWindow += 1;
    } else if (position > 0) {
      messages.splice(position, 0, createInterruptionNotice(interruption, sessionId, provider));
    } else if (!window.hasMore) {
      leftOut += 1;
    }
  }

  const { page, hasMore } = sliceTailPage(messages, limit, offset - windowOffset - newerThanWindow);
  return {
    ...window,
    messages: page,
    total: window.total + interruptions.length - leftOut,
    hasMore: hasMore || window.hasMore,
    offset,
    limit,
  };
}

/**
 * Reads a page of the transcript a session is running on now — its whole
 * history, unless its context was cleared, in which case only what has run
 * since the last clear.
 */
async function readCurrentContextHistory(
  session: { session_id: string; provider: string; provider_session_id: string | null; project_path: string | null; jsonl_path: string | null },
  requestedLimit: number | null,
  requestedOffset: number,
  options: { deferSubagentTimelines?: boolean } = {},
): Promise<FetchHistoryResult> {
  const { deferSubagentTimelines = false } = options;
  const sessionId = session.session_id;

  // App-created sessions that never produced a provider transcript yet
  // (e.g. first message still streaming) simply have no history.
  if (!session.provider_session_id) {
    return {
      messages: [],
      total: 0,
      hasMore: false,
      offset: requestedOffset,
      limit: requestedLimit,
    };
  }

  const provider = session.provider as LLMProvider;
  const providerSessions = providerRegistry.resolveHistoryReader(provider);
  const providerSessionId = session.provider_session_id;
  const projectPath = session.project_path ?? '';

  // Claude and Codex history readers parse `jsonl_path` itself, so a page
  // can be sliced from the stat-validated full-transcript cache instead of
  // re-parsing the whole file per request. Cursor and OpenCode read their
  // messages from elsewhere (store.db / shared SQLite), so that file's stat
  // says nothing about their history — they stay on the direct path.
  const transcriptPath = provider === 'claude' || provider === 'codex'
    ? session.jsonl_path
    : null;
  const interruptions = sessionWorkDb.listInterruptions(sessionId);
  const readPage = (limit: number | null, offset: number, deferTimelines: boolean) => readPageWithInterruptions(
    (providerLimit, providerOffset) => providerSessions.fetchHistory(sessionId, {
      limit: providerLimit,
      offset: providerOffset,
      projectPath,
      providerSessionId,
      deferSubagentTimelines: deferTimelines,
    }),
    interruptions,
    sessionId,
    provider,
    limit,
    offset,
  );
  const fullHistory = await sessionHistoryCache.getFullHistory({
    sessionId,
    transcriptPath,
    loadFull: () => readPage(null, 0, true),
  });

  if (fullHistory) {
    const { page, hasMore } = requestedLimit === null && requestedOffset === 0 && !fullHistory.hasMore
      ? { page: fullHistory.messages, hasMore: fullHistory.hasMore }
      // Providers slice with this same helper, so a cached page is identical
      // to what a direct `(limit, offset)` read would have returned.
      : sliceTailPage(fullHistory.messages, requestedLimit, Math.max(0, requestedOffset));
    return {
      ...fullHistory,
      // Cached history omits agent timelines; read them only for this page.
      messages: deferSubagentTimelines
        ? page
        : await attachSubagentTimelines(provider, page, { sessionId, providerSessionId }),
      hasMore,
      offset: requestedOffset,
      limit: requestedLimit,
    };
  }
  return readPage(requestedLimit, Math.max(0, requestedOffset), deferSubagentTimelines);
}

function mapSessionRowsToConversationItems(
  sessions: ReturnType<typeof sessionsDb.getPinnedSessions>,
): RecentSessionListItem[] {
  const sessionIds = sessions.map((session) => session.session_id);
  const sessionPlatforms = imSessionPlatformLookup
    ? imSessionPlatformLookup(sessionIds)
    : new Map<string, ImPlatform>();
  const scheduledJobIds = scheduledJobsDb.getScheduledJobSessionIds(sessionIds);
  const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();

  return sessions.map((session) => {
    const projectPath = session.project_path?.trim() ? session.project_path : null;
    let project = null;

    if (projectPath) {
      if (!projectCache.has(projectPath)) {
        projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
      }
      project = projectCache.get(projectPath) ?? null;
    }

    return {
      sessionId: session.session_id,
      provider: session.provider as LLMProvider,
      projectId: project?.project_id ?? null,
      projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
      sessionTitle: session.custom_name?.trim() || session.session_id,
      lastActivity: session.updated_at ?? session.created_at ?? null,
      isPinned: Boolean(session.isPinned),
      botId: session.bot_id ?? null,
      imChannelType: sessionPlatforms.get(session.session_id) ?? null,
      scheduledJobId: scheduledJobIds.get(session.session_id) ?? null,
    };
  });
}

export const sessionsService = {
  /** Check the stored owner, not a client-supplied provider, before admitting a turn. */
  assertSessionExecutable(sessionId: string): void {
    const row = sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    assertProviderNotRetired(row?.provider);
  },

  /**
   * Returns app-facing ids for provider runs that are currently processing,
   * plus every session whose background work outlived its turn, plus every
   * session whose engine is running a turn of its own.
   *
   * This is intentionally status-only: callers that only need sidebar activity
   * indicators should not attach to chat streams or request replayed messages.
   */
  async listRunningSessions(): Promise<RunningSessionEntry[]> {
    const entries: RunningSessionEntry[] = chatRunRegistry.listRunningRuns();
    const runningById = new Map(entries.map((entry) => [entry.sessionId, entry]));

    for (const provider of providerRegistry.listProviders()) {
      for (const { sessionId, tasks, startedAt } of provider.runtime.listBackgroundWork?.() ?? []) {
        const running = runningById.get(sessionId);
        if (running) {
          running.tasks = tasks;
          continue;
        }
        entries.push({
          sessionId,
          provider: provider.id,
          startedAt: tasks.length ? Math.min(...tasks.map((task) => task.startedAt))
            : startedAt ?? chatRunRegistry.getRun(sessionId)?.startedAt ?? Date.now(),
          // The completed run stays in the registry for a while, and a client
          // that subscribes with its lastSeq replays the tail it missed.
          lastSeq: chatRunRegistry.getRun(sessionId)?.lastSeq ?? 0,
          background: true,
          // Only the runtime knows whether `abort` can still reach this work
          // (an OpenCode report turn can be stopped, a lone command cannot).
          canInterrupt: provider.runtime.backgroundTasks?.canInterrupt?.(sessionId) ?? false,
          tasks,
        });
      }
    }

    // The chat-run registry only knows about turns CloudCLI drives itself, so
    // without this a session working under the Claude CLI — including one
    // CloudCLI spawned for its own Shell view — looks idle. A session already
    // listed above keeps its richer entry.
    for (const live of await listBusyClaudeCliSessions()) {
      const session = sessionsDb.getSessionByProviderSessionId(live.providerSessionId);
      if (!session || runningById.has(session.session_id)) {
        continue;
      }

      entries.push({
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        startedAt: live.startedAt,
        lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0,
        // There is no run here to abort: the turn belongs to a CLI process
        // CloudCLI does not own, so it can be reported but not interrupted.
        canInterrupt: false,
        statusText: 'Running in the Claude CLI',
      });
      runningById.set(session.session_id, entries[entries.length - 1]);
    }

    // The engine keeps running turns of its own on a session: the report turn
    // a background task's notification wakes after the turn that launched it
    // ended, and a turn that keeps going after its CloudCLI run failed. Neither
    // touches the chat-run registry, so without this the page showed the
    // session idle while its transcript kept growing. There is no run to abort,
    // so these are reported but not interruptible.
    for (const provider of providerRegistry.listProviders()) {
      for (const turn of provider.runtime.listEngineTurns?.() ?? []) {
        const session = sessionsDb.getSessionByProviderSessionId(turn.engineSessionId);
        if (!session || runningById.has(session.session_id)) {
          continue;
        }

        entries.push({
          sessionId: session.session_id,
          provider: provider.id,
          startedAt: turn.startedAt,
          lastSeq: chatRunRegistry.getRun(session.session_id)?.lastSeq ?? 0,
          canInterrupt: false,
        });
        runningById.set(session.session_id, entries[entries.length - 1]);
      }
    }

    // The engine is the only one that knows whether it picked a queued input
    // up, so the entry says whether the conversation is waiting for the engine
    // or working on the round.
    return entries.map((entry) => {
      const activity = providerRuntimeService.getSessionActivity(entry.sessionId);
      if (!activity) {
        return entry;
      }
      return { ...entry, queued: activity.queued, reporting: activity.reporting };
    });
  },

  /**
   * Returns the active conversation feed in true global activity order.
   */
  listRecentSessions(limit: number, offset: number): RecentSessionsPage {
    const page = sessionsDb.getRecentSessionsPage(limit, offset);
    const conversations = mapSessionRowsToConversationItems(page.sessions);

    return {
      conversations,
      total: page.total,
      hasMore: offset + conversations.length < page.total,
    };
  },

  /**
   * Returns every active pinned conversation across all non-archived projects,
   * including fork ancestry so the Projects view can place pinned forks.
   */
  listPinnedSessions(): PinnedSessionListItem[] {
    const rows = sessionsDb.getPinnedSessions();
    const baseItems = mapSessionRowsToConversationItems(rows);

    return rows.map((session, index) => ({
      ...baseItems[index]!,
      isPinned: true,
      forkedFromSessionId: session.forked_from_session_id ?? null,
      forkAncestors: session.forked_from_session_id
        ? sessionsDb.getForkAncestors(session.session_id)
        : [],
    }));
  },

  /**
   * Resolves the provider-native session id a runtime needs for resume.
   *
   * Callers hand provider runtimes the stable app session id; the provider
   * CLIs/SDKs only understand their own native id, which lives on the session
   * row. Ids without a row are assumed to be provider-native already (direct
   * API callers that reference sessions the watcher has not indexed yet).
   */
  resolveProviderSessionId(sessionId: string | null | undefined): string | null {
    if (!sessionId) {
      return null;
    }

    const session = sessionsDb.getSessionById(sessionId);
    return session ? session.provider_session_id : sessionId;
  },

  /**
   * The engine transcript recorded for an app session, or null before the
   * session synchronizer has indexed it.
   */
  resolveTranscriptPath(sessionId: string): string | null {
    return sessionsDb.getSessionById(sessionId)?.jsonl_path ?? null;
  },

  /**
   * Normalizes one provider-native event into frontend session message events.
   */
  normalizeMessage(
    providerName: string,
    raw: unknown,
    sessionId: string | null,
  ): NormalizedMessage[] {
    return providerRegistry.resolveProvider(providerName).sessions.normalizeMessage(raw, sessionId);
  },

  /**
   * Allocates a stable app-facing session id before any provider run happens.
   *
   * This is the entry point of the session gateway: the frontend calls this
   * (via `POST /api/providers/sessions`) when the user starts a brand-new
   * chat, navigates to the returned id immediately, and the id never changes
   * for the lifetime of the conversation. The provider-native id is mapped to
   * this row later, when the provider runtime announces it mid-run. Its title
   * comes directly from the first visible CloudCLI message — its first
   * sentence, capped — and stays followable: once the engine generates its own
   * title, a later synchronizer pass replaces this one (unless the user
   * renames the session).
   */
  createAppSession(
    provider: LLMProvider,
    projectPath: string,
    initialMessage: string,
    options: {
      clientRequestId?: string | null;
      sessionId?: string | null;
      worktree?: { path: string; branch: string | null };
    } = {},
  ): CreateAppSessionResult {
    assertProviderNotRetired(provider);
    const normalizedProjectPath = projectPath.trim();
    if (!normalizedProjectPath) {
      throw new AppError('projectPath is required.', {
        code: 'PROJECT_PATH_REQUIRED',
        statusCode: 400,
      });
    }

    // One submit attempt may reach this route several times (double click,
    // fetch retry, a duplicate frame from another tab). Replaying the first
    // answer is what keeps one message from opening several conversations.
    const clientRequestId = options.clientRequestId?.trim() || null;
    const now = Date.now();
    if (clientRequestId) {
      const alreadyCreated = readIdempotentSession(clientRequestId, now);
      if (alreadyCreated) {
        return alreadyCreated;
      }
    }

    const sessionId = options.sessionId?.trim() || randomUUID();
    const sessionName = buildCloudCliSessionName(initialMessage);
    sessionsDb.createAppSession(sessionId, provider, normalizedProjectPath, sessionName, options.worktree);

    const result: CreateAppSessionResult = {
      sessionId,
      provider,
      projectPath: normalizedProjectPath,
      sessionName,
    };

    if (clientRequestId) {
      rememberIdempotentSession(clientRequestId, result, now);
    }

    return result;
  },

  /**
   * Branches a session into an independent one containing its conversation up
   * to `upToAnchorId` (the whole thing when omitted).
   *
   * The source is left completely untouched — this is the "try two approaches"
   * action, not a destructive one.
   */
  async forkSessionById(
    sessionId: string,
    options: { upToAnchorId?: string; title?: string } = {},
  ): Promise<CreateAppSessionResult> {
    const source = sessionsDb.getSessionById(sessionId);
    if (!source) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = source.provider as LLMProvider;
    const fork = providerRegistry.resolveProvider(provider).fork;
    if (!fork) {
      throw new AppError(`Sessions cannot be forked for provider "${provider}".`, {
        code: 'FORK_NOT_SUPPORTED',
        statusCode: 409,
      });
    }

    // A session that has never run has no transcript to copy, so there is
    // nothing a fork of it could resume from. An empty `jsonl_path` is fine:
    // ZCode and OpenCode keep conversations in their own engine stores, and
    // their fork facets never touch the file.
    if (!source.provider_session_id) {
      throw new AppError('This session has not produced a transcript yet.', {
        code: 'FORK_SOURCE_NOT_READY',
        statusCode: 409,
      });
    }

    const sessionName = options.title?.trim()
      || `${source.custom_name?.trim() || 'Session'} (fork)`;

    const forked = await fork.forkSession({
      providerSessionId: source.provider_session_id,
      // Engine-stored sessions (ZCode, OpenCode) carry no transcript path and
      // their facets never touch one; file-backed providers validate the file.
      jsonlPath: source.jsonl_path ?? '',
      projectPath: source.project_path ?? '',
      upToAnchorId: options.upToAnchorId,
      title: sessionName,
    });

    const forkSessionId = randomUUID();
    sessionsDb.createForkedSession({
      sessionId: forkSessionId,
      provider,
      projectPath: source.project_path ?? '',
      customName: sessionName,
      // A typed fork title is user intent; the auto-derived "(fork)" name
      // stays followable so the engine can replace it with its own.
      nameLocked: Boolean(options.title?.trim()),
      providerSessionId: forked.providerSessionId,
      jsonlPath: forked.jsonlPath,
      forkedFromSessionId: sessionId,
      // A fork that silently dropped to the catalog default would answer
      // differently from the conversation it was branched from.
      model: source.model,
      effort: source.effort,
      permissionMode: source.permission_mode,
    });

    // The fork resumes the same conversation under a new provider session id,
    // so the window the SDK reported for the source would no longer be found.
    // Without it the page's first reading measures a 1M conversation against
    // the 200k default until the fork's first turn reports its own.
    if (provider === 'claude') {
      const reportedWindow = getReportedClaudeContextWindow(source.provider_session_id);
      if (reportedWindow) {
        rememberClaudeContextWindow(forked.providerSessionId, reportedWindow);
      }
    }

    await broadcastSessionUpserted(forkSessionId);

    return {
      sessionId: forkSessionId,
      provider,
      projectPath: source.project_path ?? '',
      sessionName,
    };
  },

  /**
   * Resolves the provider-native id only for an explicit user copy action.
   * Normal session payloads continue to expose only the stable app id.
   */
  getProviderSessionId(sessionId: string): string {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (!session.provider_session_id) {
      throw new AppError('This session ID is not available yet.', {
        code: 'PROVIDER_SESSION_ID_NOT_AVAILABLE',
        statusCode: 409,
      });
    }

    return session.provider_session_id;
  },

  /**
   * Fetches persisted history by app session id.
   *
   * Provider and provider-specific lookup hints are resolved from the indexed
   * session metadata in the database. The provider adapter receives the
   * provider-native session id (the one written into transcripts on disk),
   * and every returned message is remapped back to the app session id so
   * provider ids never reach the frontend.
   */
  /**
   * Resolves where a conversation must resume from so that one already-sent
   * message, and everything after it, is replaced.
   *
   * Returns `null` when the provider cannot do this at all, which is how the
   * chat gateway knows to refuse the request rather than silently sending the
   * edit as a new message at the end of the conversation.
   */
  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null } | null> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    if (!sessions.resolveEditAnchor) {
      return null;
    }

    return sessions.resolveEditAnchor(sessionId, anchorId);
  },

  /**
   * Whether editing a message on this session's provider means rewinding it on
   * disk first, rather than handing the anchor to the runtime as a resume
   * option.
   *
   * Answering this without doing anything is the point: the rewind moves the
   * session onto a different provider transcript and cannot be undone, so the
   * gateway has to know which shape the run takes before it commits to one.
   */
  providerRewindsForEdit(sessionId: string): boolean {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    return Boolean(providerRegistry.resolveProvider(session.provider as LLMProvider).sessions.rewindSession);
  },

  /**
   * Rewinds a session on disk so `keepThroughId` is the last row it holds.
   *
   * Only call this once the run is admitted — see `providerRewindsForEdit`.
   */
  async rewindSessionForEdit(sessionId: string, keepThroughId: string | null): Promise<void> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    await sessions.rewindSession?.(sessionId, keepThroughId);
  },

  /**
   * Clears a session's context. The session keeps its id, its name and its
   * whole visible history; the next message starts a new provider session, so
   * the model reads none of what came before.
   *
   * `cleared` is false when there was nothing to clear — the session has not
   * run since it was created or last cleared. Refused while the session is
   * working: a turn or background task still writing to the old transcript
   * would be answering into a context the user has already left.
   */
  async clearSessionContext(sessionId: string): Promise<{ sessionId: string; cleared: boolean }> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = session.provider as LLMProvider;
    if (!providerCapabilitiesService.getProviderCapabilities(provider)?.supportsContextClearing) {
      throw new AppError(`Context cannot be cleared for provider "${provider}".`, {
        code: 'CONTEXT_CLEAR_NOT_SUPPORTED',
        statusCode: 409,
      });
    }

    const runtime = providerRegistry.resolveProvider(provider).runtime;
    const hasResidentSession = provider === 'codex' || provider === 'antigravity';
    const hasBackgroundWork = (runtime.listBackgroundWork?.() ?? [])
      .some((entry) => entry.sessionId === sessionId);
    if (chatRunRegistry.isProcessing(sessionId) || hasBackgroundWork || (hasResidentSession && runtime.hasSessionWork?.(sessionId))) {
      throw new AppError('Wait for the session to finish, or stop it, before clearing its context.', {
        code: 'SESSION_BUSY',
        statusCode: 409,
      });
    }

    // A session cleared seconds after a turn may not have been indexed yet,
    // and the transcript path is what the earlier conversation is read back
    // through. Index what was written since the session began, so the path is
    // on the row before the row lets go of it. Best effort: the indexer also
    // records the path when it meets the file later.
    // Codex and Antigravity locate transcripts by engine id. Keep the busy check,
    // detach and resident release synchronous so no new turn can intervene.
    if (!hasResidentSession && session.provider_session_id && !session.jsonl_path) {
      try {
        await providerRegistry.resolveProvider(provider).sessionSynchronizer
          .synchronize(new Date(session.created_at));
      } catch (error) {
        console.warn(`[Sessions] Could not index session ${sessionId} before clearing its context:`, error);
      }
    }

    const cleared = sessionsDb.clearProviderSessionContext(sessionId);
    if (cleared) {
      if (hasResidentSession) runtime.releaseSession?.(sessionId);
      sessionInvalidationHook?.(sessionId, 'cleared');
      // The cached transcript is the one the session just left.
      sessionHistoryCache.invalidate(sessionId);
      await broadcastSessionUpserted(sessionId);
    }

    return { sessionId, cleared };
  },

  async fetchHistory(
    sessionId: string,
    options: Pick<FetchHistoryOptions, 'limit' | 'offset'> = {},
  ): Promise<FetchHistoryResult> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const provider = session.provider as LLMProvider;
    const projectPath = session.project_path ?? '';
    const requestedLimit = options.limit ?? null;
    const requestedOffset = options.offset ?? 0;

    // Re-read confirmations even on a transcript cache hit. Never modify the shared result.
    const withReceipts = (history: FetchHistoryResult) => {
      const botId = session.bot_id;
      if (!botId) return history;
      let receipts: Map<string, string> | undefined;
      for (const message of history.messages) {
        const proposal = readBotProfileProposal(message);
        if (proposal?.botId !== botId || proposal.status !== 'proposed' || typeof proposal.proposalId !== 'string') continue;
        receipts ??= botsDb.appliedProfileProposals(botId, sessionId);
        message.toolResult = {
          ...message.toolResult!,
          toolUseResult: {
            ...proposal,
            appliedAt: receipts.get(proposal.proposalId) ?? null,
            legacyProposalSessionId: proposal.tracksConfirmation ? undefined : sessionId,
          },
        };
      }
      return history;
    };

    // A session whose context was cleared reads as one conversation: every
    // earlier part, each closed by its marker, then whatever has run since.
    const clearedSegments = sessionsDb.getClearedContextSegments(sessionId);
    if (clearedSegments.length === 0) {
      const page = await readCurrentContextHistory(session, requestedLimit, requestedOffset);
      return withReceipts({ ...page, messages: page.messages.map(row => ({ ...row, sessionId })) });
    }

    // Count every segment, but only project rows the client will receive.
    // Do not trust provider.total here: it can count restart notices omitted from a full read.
    const parts: Array<{ size: number; source: SubagentTimelineSource; at: (index: number) => NormalizedMessage }> = [];
    for (const segment of clearedSegments) {
      parts.push(await readClearedContextSegment(sessionId, provider, projectPath, segment));
    }
    const current = session.provider_session_id
      ? await readCurrentContextHistory(session, null, 0, { deferSubagentTimelines: true })
      : null;
    if (current && session.provider_session_id) {
      parts.push({
        size: current.messages.length,
        source: { sessionId, providerSessionId: session.provider_session_id },
        at: i => ({ ...current.messages[i], sessionId }),
      });
    }
    const total = parts.reduce((sum, part) => sum + part.size, 0);
    const end = Math.max(0, total - Math.max(0, requestedOffset));
    const start = requestedLimit === null ? 0 : Math.max(0, end - Math.max(0, requestedLimit));
    const messages: NormalizedMessage[] = [];
    let base = 0;
    for (const part of parts) {
      const partRows: NormalizedMessage[] = [];
      for (let i = Math.max(0, start - base); i < Math.min(part.size, end - base); i++) {
        partRows.push(part.at(i));
      }
      if (partRows.length > 0) {
        const enriched = partRows.some((row) => row.subagent)
          ? await attachSubagentTimelines(provider, partRows, part.source)
          : partRows;
        messages.push(...enriched);
      }
      base += part.size;
    }
    return withReceipts({
      messages, total, hasMore: start > 0, offset: requestedOffset, limit: requestedLimit,
      tokenUsage: current ? current.tokenUsage : null,
    });
  },

  /**
   * Reads what one agent of a workflow run did, for the card that opened it.
   *
   * Not found covers both a provider that spawns no workflow agents and a run
   * that left no transcript for this agent: either way there is nothing to
   * show, and the card says so in one line.
   */
  async readWorkflowAgentActivity(sessionId: string, runId: string, agentId: string): Promise<WorkflowAgentActivity> {
    const session = sessionsDb.getSessionById(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const sessions = providerRegistry.resolveProvider(session.provider as LLMProvider).sessions;
    const activity = await sessions.readWorkflowAgentActivity?.(sessionId, runId, agentId);
    if (!activity) {
      throw new AppError(`Workflow agent "${agentId}" was not found.`, {
        code: 'WORKFLOW_AGENT_NOT_FOUND',
        statusCode: 404,
      });
    }

    return activity;
  },

  /**
   * Resolves one session (by app id, falling back to the provider-native id)
   * to its metadata plus the owning project.
   *
   * This backs deep links like `/session/:sessionId`: the frontend's paginated
   * project payloads only carry each project's first session page, so a
   * session opened directly by URL may not be present client-side at all —
   * this lookup is the authoritative way to learn which project owns it.
   */
  getSessionDetailsById(sessionId: string): SessionDetails {
    const session =
      sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const projectPath = session.project_path?.trim() ? session.project_path : null;
    const project = projectPath ? projectsDb.getProjectPath(projectPath) : null;

    return {
      sessionId: session.session_id,
      provider: session.provider as LLMProvider,
      summary: session.custom_name?.trim() || '',
      createdAt: session.created_at ?? null,
      updatedAt: session.updated_at ?? null,
      lastActivity: session.updated_at ?? session.created_at ?? null,
      isArchived: Boolean(session.isArchived),
      botId: session.bot_id ?? null,
      project: project && projectPath
        ? {
            projectId: project.project_id,
            path: projectPath,
            fullPath: projectPath,
            displayName: resolveProjectDisplayName(projectPath, project.custom_project_name),
            isStarred: Boolean(project.isStarred),
            isArchived: Boolean(project.isArchived),
          }
        : null,
    };
  },

  /**
   * Returns archived sessions with enough project metadata for the sidebar to
   * group, filter, open, and restore them without a per-row follow-up query.
   */
  listArchivedSessions(): ArchivedSessionListItem[] {
    const archivedSessions = sessionsDb.getArchivedSessions();
    const projectCache = new Map<string, ReturnType<typeof projectsDb.getProjectPath>>();

    return archivedSessions.map((session) => {
      const projectPath = session.project_path?.trim() ? session.project_path : null;
      let project = null;

      if (projectPath) {
        if (!projectCache.has(projectPath)) {
          projectCache.set(projectPath, projectsDb.getProjectPath(projectPath));
        }
        project = projectCache.get(projectPath) ?? null;
      }

      return {
        sessionId: session.session_id,
        provider: session.provider as LLMProvider,
        projectId: project?.project_id ?? null,
        projectPath,
        projectDisplayName: resolveProjectDisplayName(projectPath, project?.custom_project_name),
        sessionTitle: session.custom_name?.trim() || session.session_id,
        createdAt: session.created_at ?? null,
        updatedAt: session.updated_at ?? null,
        lastActivity: session.updated_at ?? session.created_at ?? null,
        isProjectArchived: Boolean(project?.isArchived),
        botId: session.bot_id ?? null,
      };
    });
  },

  /**
   * Archives or permanently deletes one persisted session row by id.
   *
   * Soft-delete mirrors the project behavior by toggling `isArchived` so the
   * row disappears from active lists but remains restorable. Force-delete
   * optionally removes the transcript file before deleting the database row.
   */
  async deleteOrArchiveSessionById(
    sessionId: string,
    options: {
      force?: boolean;
      deletedFromDisk?: boolean;
    } = {},
  ): Promise<{ sessionId: string; action: 'archived' | 'deleted'; deletedFromDisk: boolean }> {
    const session =
      sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const resolvedSessionId = session.session_id;

    // A conversation with work in flight cannot be archived away: the work
    // would keep running against a session the user can no longer see. The
    // admission closes first, so no run starts between the check and the
    // action.
    providerRuntimeService.closeSessionAdmission(resolvedSessionId);
    let keepAdmissionClosed = false;
    try {
      if (providerRuntimeService.hasSessionWork(resolvedSessionId)) {
        throw new AppError(
          'This conversation still has work running — a background task or a report the engine is still making. '
          + 'Wait for it to finish, or stop it, before archiving the conversation.',
          { code: 'SESSION_HAS_ACTIVE_WORK', statusCode: 409 },
        );
      }
      // An idle resident process is closed with the conversation, so the
      // engine does not keep working for a session that is gone. The
      // admission stays closed until the action is done.
      providerRuntimeService.releaseSession(resolvedSessionId);

      const result = await archiveOrDeleteResolvedSession(session, resolvedSessionId, options);
      sessionInvalidationHook?.(resolvedSessionId, result.action);
      // A deleted conversation is gone for good; an archived one opens again
      // when it is restored.
      keepAdmissionClosed = result.action === 'deleted';
      return result;
    } finally {
      if (!keepAdmissionClosed) {
        providerRuntimeService.openSessionAdmission(resolvedSessionId);
      }
    }
  },

  /**
   * Restores one archived session back into the active sidebar lists.
   */
  restoreSessionById(sessionId: string): { sessionId: string; isArchived: false } {
    const session =
      sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionIsArchived(session.session_id, false);
    return { sessionId: session.session_id, isArchived: false };
  },

  /**
   * Renames one session by id without requiring the caller to pass provider.
   *
   * A user rename locks the name: engine-generated titles never overwrite it.
   */
  renameSessionById(sessionId: string, summary: string): { sessionId: string; summary: string } {
    const session =
      sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    const result = sessionsDb.applySessionTitle({
      sessionId: session.session_id,
      name: summary,
      source: 'user',
      caller: 'user-rename',
    });
    if (result.textChanged) {
      void broadcastSessionUpserted(session.session_id, { metadataOnly: true }).catch((error: unknown) => {
        console.warn('[Sessions] Failed to broadcast renamed session:', error);
      });
    }
    return { sessionId: session.session_id, summary };
  },

  /**
   * Pins or unpins one session by id. Sets the flag rather than toggling it,
   * so a retried request cannot flip it back.
   */
  setSessionPinnedById(sessionId: string, isPinned: boolean): { sessionId: string; isPinned: boolean } {
    const session =
      sessionsDb.getSessionById(sessionId) ?? sessionsDb.getSessionByProviderSessionId(sessionId);
    if (!session) {
      throw new AppError(`Session "${sessionId}" was not found.`, {
        code: 'SESSION_NOT_FOUND',
        statusCode: 404,
      });
    }

    sessionsDb.updateSessionIsPinned(session.session_id, isPinned);
    if (Boolean(session.isPinned) !== isPinned) {
      void broadcastSessionUpserted(session.session_id, { metadataOnly: true }).catch((error: unknown) => {
        console.warn('[Sessions] Failed to broadcast pinned session:', error);
      });
    }
    return { sessionId: session.session_id, isPinned };
  },

  /**
   * Whether the provider declares session-scoped external artifact directories.
   */
  supportsSessionArtifactDirs(provider: LLMProvider): boolean {
    return typeof providerRegistry.resolveHistoryReader(provider).listSessionArtifactDirs === 'function';
  },

  /**
   * Resolves provider-owned artifact directories for one active native session.
   * Providers that do not write session-scoped artifacts outside the workspace
   * omit `listSessionArtifactDirs` and yield an empty list.
   */
  listSessionArtifactDirs(provider: LLMProvider, nativeSessionId: string): string[] {
    const trimmedId = nativeSessionId.trim();
    if (!trimmedId) {
      return [];
    }
    return providerRegistry.resolveHistoryReader(provider).listSessionArtifactDirs?.(trimmedId) ?? [];
  },

  /**
   * Cleans up provider-native storage (transcripts, brain directories, summary DB rows)
   * for an entire project path when a project is permanently deleted.
   */
  async deleteProviderProjectStorage(projectPath: string): Promise<void> {
    await cleanupProviderProjectStorage(projectPath);
  },
};
