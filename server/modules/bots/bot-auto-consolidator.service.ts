/**
 * Background auto-consolidation pipeline (`BotAutoConsolidator`) for dedicated workspace Bots:
 * - Triggered deterministically on 4 lifecycle boundaries without requiring manual user clicks:
 *   1. Interactive turn idle debounce (default 5 minutes after turn completion);
 *   2. Before/on `/clear` context reset (`onSessionInvalidated(..., 'cleared')`);
 *   3. Scheduled-job session rotation (`setScheduledJobRotationHook`);
 *   4. After a successful manual `/compact` or automatic context compaction (`release({ compacted: true })`).
 * - Strictly yields to foreground turns in sub-millisecond time via synchronous `preempt(botId)`
 *   (`AbortController.abort()` + generation fencing), never blocking user chat or mutating `AGENTS.md`.
 * - Persists incremental updates idempotently to `.bot/episodes/YYYY-MM-DD.md`, `.bot/STATE.md`
 *   (via `botsService.patchWorkingState`), `MEMORY.md`, and `BotMemoryManager` (`episodic` / `semantic`).
 *
 * Consumers: `bots-runtime.service.ts`, `server/modules/bots/index.ts`, and Phase 2 tests.
 */

import { isRetiredProvider } from '@/shared/index.js';
import { createHash } from 'node:crypto';

import { scheduledJobsDb } from '@/modules/database/index.js';
import { isProjectForceDeleting } from '@/modules/projects/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import { broadcastBotsChanged } from '@/modules/websocket/index.js';
import { stripBotContextEnvelopeText } from '@/shared/bot-context-envelope.js';
import type {
  BotActivityUsage,
  BotConsolidationContext,
  BotConsolidationExtractor,
  BotConsolidationFact,
  BotConsolidationPlan,
  BotConsolidationTrigger,
  BotRecord,
  BotWorkingState,
  NormalizedMessage,
  PatchBotWorkingStateInput,
  PersistedConsolidationCursor,
  PersistedPendingConsolidation,
} from '@/shared/types.js';
import { AppError, isBotConsolidationCompactionNoise } from '@/shared/utils.js';

import { appendBotActivity } from './bot-activity.store.js';
import { observeMemoryCandidate, removeMemoryCandidates } from './bot-memory-candidates.store.js';
import { evaluateLongTermMemoryAdmission, isBotMemoryExpired } from './bot-memory-gate.js';
import { recordBotMetric } from './bot-telemetry.service.js';
import type { BotAgentPromptRunner } from './bot-agent-extractor.service.js';
import { createAgentConsolidationExtractor } from './bot-agent-extractor.service.js';
import type { BotMemoryManager } from './bot-memory-manager.service.js';
import {
  botMemoryManager,
  findSemanticMemoryDuplicateReason,
  stripLeadingMemoryDiaryDate,
} from './bot-memory-manager.service.js';
import type { BotRunRegistry } from './bot-run-registry.service.js';
import { botRunRegistry } from './bot-run-registry.service.js';
import { botWorkspaceStore, formatEpisodeDateKey } from './bot-workspace.store.js';
import { botsService } from './bots.service.js';

export const DEFAULT_BOT_IDLE_CONSOLIDATION_MS = 5 * 60 * 1000;
export const MAX_IDLE_EXTRACTION_FAILURES_BEFORE_FALLBACK = 3;

// History and persistence failures must be bounded independently of extraction.
const MAX_OTHER_BOUNDARY_FAILURES = 3;
type BoundaryAttempts = { extraction: number; other: number };

const MAX_FACT_CHARS = 220;
const MAX_GOALS_PER_STATE = 8;
const MAX_BLOCKERS_PER_STATE = 6;

const PREFERENCE_PATTERNS: readonly RegExp[] = [
  /(?:以后|今后|默认|一直|统一|原则上|记住|务必|不要|禁止|优先|习惯)/,
  /\b(?:always|never|prefer|default to|remember to|convention|standard|rule)\b/i,
];

const BLOCKER_PATTERNS: readonly RegExp[] = [
  /(?:阻塞|卡住|卡在|待确认|等待[^，。；;]{1,28}|无法[^，。；;]{1,28}|失败[^，。；;]{0,16})/,
  /\b(?:blocked by|waiting for|blocker:|cannot proceed)\b/i,
];

const RESOLVED_PATTERNS: readonly RegExp[] = [
  /(?:已解决|已修复|已完成|已通过|已解除|搞定|合入|已合并|验证通过)/,
  /\b(?:resolved|fixed|completed|merged|passed|done)\b/i,
];

export type BotConsolidationResult =
  | {
    status: 'consolidated';
    botId: string;
    sessionId: string;
    trigger: BotConsolidationTrigger;
    episodeWritten: boolean;
    stateUpdated: boolean;
    durableFactsWritten: number;
    candidatesStaged?: number;
    invalidatedFactsCount: number;
  }
  | {
    status: 'skipped' | 'preempted' | 'failed';
    botId: string;
    sessionId: string;
    trigger: BotConsolidationTrigger;
    reason: string;
  };

export type BotAutoConsolidatorOptions = {
  idleDelayMs?: number;
  runRegistry?: BotRunRegistry;
  memoryManager?: BotMemoryManager;
  isSessionBusy?: (sessionId: string) => boolean;
  fetchSessionMessages?: (sessionId: string) => Promise<NormalizedMessage[]>;
  extractor?: BotConsolidationExtractor;
  /** Optional local-Agent prompt runner override used by the default agent extractor (for tests). */
  runAgentPrompt?: BotAgentPromptRunner;
  /** Timeout (ms) for each local-Agent structured consolidation call before falling back. */
  agentTimeoutMs?: number;
  now?: () => Date;
  onConsolidated?: (result: BotConsolidationResult) => void;
};

export type BotAutoConsolidator = {
  /** Schedules (or resets) the post-turn idle debounce consolidation timer for a Bot session. */
  scheduleIdleConsolidation(botId: string, sessionId: string): void;
  /** Runs an immediate incremental consolidation (e.g. on `/clear`, rotation, or post-compaction). */
  triggerImmediate(
    botId: string,
    sessionId: string,
    trigger: 'clear' | 'rotation' | 'compact',
    options?: { allowWhileBotLocked?: boolean; rescheduleOnDefer?: boolean },
  ): Promise<BotConsolidationResult>;
  /**
   * Synchronously re-anchors a persisted consolidation cursor when `/clear` moves a
   * segment-indexed provider's (`codex` / `antigravity`) live transcript into a cleared
   * segment whose message IDs are prefixed with `${clearedProviderSessionId}:`.
   * Consumed by `bots-runtime.service.ts` (`onSessionInvalidated(..., 'cleared')`).
   */
  reanchorClearedSessionCursor(
    botId: string,
    sessionId: string,
    clearedProviderSessionId: string,
    earlierProviderSessionIds?: readonly string[],
  ): boolean;
  /**
   * Synchronously aborts any in-flight consolidation for `botId` so foreground user/scheduled
   * turns never wait on background maintenance. When `activeSessionId` is provided, only that
   * session's idle timer is cleared while pending idle timers for other sessions of the same
   * Bot are preserved and re-queued once the Bot returns to idle. Pass null before
   * session selection to preserve all timers, omit the argument on Bot deactivation.
   */
  preempt(botId: string, activeSessionId?: string | null): boolean;
  /** Cancels any pending idle timer tied to `sessionId` (e.g. on session archive/delete). */
  cancelSession(sessionId: string, projectPath?: string): void;
  /** Returns true when a background consolidation is currently running for `botId`. */
  isConsolidating(botId: string): boolean;
  /** Clears all timers and aborts all in-flight consolidations during runtime shutdown. */
  shutdown(): void;
};

function truncateInline(text: string, maxChars: number): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function cleanUserText(raw: string): string {
  return stripBotContextEnvelopeText(raw).trim();
}

function splitMeaningfulSentences(text: string): string[] {
  return text
    .split(/[\r\n]+|(?<=[。！？!?；;])/)
    .map((part) => part.replace(/^[-*+\d.)\s]+/, '').trim())
    .filter((part) => part.length >= 6);
}

function buildMessageStableKey(msg: NormalizedMessage): string {
  const id = typeof msg.id === 'string' ? msg.id.trim() : '';
  if (id) {
    return `id:${id}`;
  }
  const hash = createHash('sha256');
  hash.update(msg.role || '');
  hash.update('|');
  hash.update(msg.kind || '');
  hash.update('|');
  hash.update((msg.content || '').slice(0, 160));
  return `h:${hash.digest('hex').slice(0, 16)}`;
}

function buildDeltaSignature(messages: NormalizedMessage[]): string {
  const hash = createHash('sha256');
  for (const msg of messages) {
    hash.update(buildMessageStableKey(msg));
    const content = msg.content || '';
    // Legacy signatures capped the body at 160. Even an exact 160-character body
    // could be a shortened message, so only preserve the old framing below that limit.
    hash.update(content.length >= 160 ? `|${content.length}:` : '|');
    hash.update(content);
    hash.update('\n');
  }
  return hash.digest('hex').slice(0, 16);
}

function mergeUniqueTail(existing: string[], additions: string[], maxItems: number): string[] {
  const seen = new Set(existing.map((item) => item.trim().toLowerCase()));
  const next = [...existing];
  for (const raw of additions) {
    const trimmed = raw.trim();
    if (!trimmed) {
      continue;
    }
    const key = trimmed.toLowerCase();
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    next.push(trimmed);
  }
  return next.slice(-maxItems);
}

function unwrapConsolidationToolCall(msg: NormalizedMessage): {
  name: string;
  inputRec: Record<string, unknown> | null;
} {
  const rawName = (msg.toolName || '').trim();
  const rawInput = msg.toolInput && typeof msg.toolInput === 'object' && !Array.isArray(msg.toolInput)
    ? (msg.toolInput as Record<string, unknown>)
    : null;
  if (rawName === 'call_mcp_tool' && rawInput) {
    const innerTool = typeof rawInput.ToolName === 'string'
      ? rawInput.ToolName.trim()
      : typeof rawInput.toolName === 'string'
        ? rawInput.toolName.trim()
        : '';
    const rawArgs = rawInput.Arguments !== undefined ? rawInput.Arguments : rawInput.arguments;
    let parsedArgs: Record<string, unknown> | null = null;
    if (rawArgs && typeof rawArgs === 'object' && !Array.isArray(rawArgs)) {
      parsedArgs = rawArgs as Record<string, unknown>;
    } else if (typeof rawArgs === 'string' && rawArgs.trim().startsWith('{')) {
      try {
        const parsed: unknown = JSON.parse(rawArgs);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          parsedArgs = parsed as Record<string, unknown>;
        }
      } catch {
        parsedArgs = null;
      }
    }
    if (innerTool) {
      return { name: innerTool, inputRec: parsedArgs };
    }
  }
  return { name: rawName, inputRec: rawInput };
}

function collectToolSummary(messages: NormalizedMessage[]): {
  toolCalls: number;
  alreadyPatchedState: boolean;
  distinctTools: string[];
  retainedMemoriesInDelta: string[];
} {
  let toolCalls = 0;
  let alreadyPatchedState = false;
  const distinctTools: string[] = [];
  const retainedMemoriesInDelta: string[] = [];
  const seen = new Set<string>();

  for (const msg of messages) {
    if (msg.kind !== 'tool_use' && !msg.toolName) {
      continue;
    }
    const { name, inputRec } = unwrapConsolidationToolCall(msg);
    if (!name) {
      continue;
    }
    toolCalls += 1;
    const failed = Boolean(msg.isError || msg.toolResult?.isError);
    const agendaWrite = (name === 'bot_agenda' || name.endsWith('__bot_agenda'))
      && (inputRec?.action === 'upsert' || inputRec?.action === 'resolve');
    if (msg.toolResult && !failed && (agendaWrite || name === 'bot_state_patch' || name.endsWith('__bot_state_patch'))) {
      alreadyPatchedState = true;
    }
    if (!failed && inputRec) {
      if (name === 'bot_memory_retain' || name.endsWith('__bot_memory_retain')) {
        const content = typeof inputRec.content === 'string' ? inputRec.content.trim() : '';
        const cat = typeof inputRec.category === 'string' ? inputRec.category.trim() : 'fact';
        if (content && retainedMemoriesInDelta.length < 8) {
          retainedMemoriesInDelta.push(`retained(${cat}): ${truncateInline(content, 140)}`);
        }
      } else if (name === 'bot_memory_invalidate' || name.endsWith('__bot_memory_invalidate')) {
        const targetId = typeof inputRec.targetRecordId === 'string' ? inputRec.targetRecordId.trim() : '';
        if (targetId && retainedMemoriesInDelta.length < 8) {
          retainedMemoriesInDelta.push(`invalidated: ${targetId}`);
        }
      }
    }
    if (!seen.has(name)) {
      seen.add(name);
      distinctTools.push(name);
    }
  }

  return { toolCalls, alreadyPatchedState, distinctTools, retainedMemoriesInDelta };
}

function buildConsolidationRecallQuery(messages: NormalizedMessage[]): string {
  const snippets: string[] = [];
  let total = 0;
  for (let idx = messages.length - 1; idx >= 0 && snippets.length < 4; idx--) {
    const msg = messages[idx]!;
    if (msg.kind === 'thinking' || isBotConsolidationCompactionNoise(msg)) {
      continue;
    }
    if ((msg.role === 'user' || msg.role === 'assistant') && (msg.kind === 'text' || !msg.kind)) {
      const cleaned = msg.role === 'user'
        ? cleanUserText(String(msg.content ?? ''))
        : String(msg.content ?? '').replace(/\s+/g, ' ').trim();
      if (!cleaned || cleaned.length < 4) {
        continue;
      }
      const clipped = truncateInline(cleaned, 160);
      snippets.unshift(clipped);
      total += clipped.length;
      if (total >= 420) {
        break;
      }
    }
  }
  return snippets.join(' ').slice(0, 480);
}

/**
 * Conservative zero-dependency fallback transcript distiller used when the local Agent
 * extractor is unavailable after retries or on immediate lifecycle boundaries (`/clear`,
 * `/compact`, `rotation`). Intentionally omits raw `Q → A` episodic text so un-distilled
 * chat transcripts never pollute `.bot/episodes/` or warm snapshots; only preserves explicit
 * durable user preferences/rules and unresolved blockers.
 */
export function defaultExtractConsolidationPlan(
  context: BotConsolidationContext,
): BotConsolidationPlan | null {
  const userTexts: string[] = [];
  const assistantTexts: string[] = [];

  for (const msg of context.messages) {
    if (msg.kind === 'thinking' || isBotConsolidationCompactionNoise(msg)) {
      continue;
    }
    const content = typeof msg.content === 'string' ? msg.content.trim() : '';
    if (!content) {
      continue;
    }
    if (msg.role === 'user' && (msg.kind === 'text' || !msg.kind)) {
      const cleaned = cleanUserText(content);
      if (cleaned) {
        userTexts.push(cleaned);
      }
    } else if (msg.role === 'assistant' && (msg.kind === 'text' || !msg.kind)) {
      assistantTexts.push(content);
    }
  }

  const { toolCalls } = collectToolSummary(context.messages);
  if (userTexts.length === 0 || (assistantTexts.length === 0 && toolCalls === 0)) {
    return null;
  }

  const lastAssistant = assistantTexts.length > 0
    ? truncateInline(assistantTexts[assistantTexts.length - 1], 140)
    : '';

  // Extract explicit durable preferences / rules stated by the user, scanning from the
  // latest messages backward so updated preferences at the end of a long conversation win.
  const latestFactsReversed: BotConsolidationFact[] = [];
  const seenFacts = new Set<string>();
  for (let textIdx = userTexts.length - 1; textIdx >= 0; textIdx--) {
    const sentences = splitMeaningfulSentences(userTexts[textIdx] ?? '');
    for (let sentIdx = sentences.length - 1; sentIdx >= 0; sentIdx--) {
      const sentence = sentences[sentIdx]!;
      if (sentence.length > MAX_FACT_CHARS || sentence.endsWith('?') || sentence.endsWith('？')) {
        continue;
      }
      if (!PREFERENCE_PATTERNS.some((pattern) => pattern.test(sentence))) {
        continue;
      }
      const key = sentence.toLowerCase();
      if (seenFacts.has(key)) {
        continue;
      }
      seenFacts.add(key);
      latestFactsReversed.push({
        content: truncateInline(sentence, MAX_FACT_CHARS),
        category: 'preference',
        importance: 3,
        trustLevel: 'untrusted_fallback',
        tags: ['auto-consolidated', 'fallback-unverified', context.trigger],
      });
      if (latestFactsReversed.length >= 3) {
        break;
      }
    }
    if (latestFactsReversed.length >= 3) {
      break;
    }
  }
  const durableFacts = latestFactsReversed.reverse();

  // Conservative workbench maintenance: if the Bot already updated its workbench via MCP in this
  // delta, avoid overwriting its curated blockers; otherwise only capture explicit unresolved blockers.
  let statePatch: PatchBotWorkingStateInput | undefined;
  if (!context.alreadyPatchedStateInDelta && lastAssistant) {
    const current = context.bot.workingState;
    const discoveredBlockers: string[] = [];
    for (const sentence of splitMeaningfulSentences(lastAssistant)) {
      if (
        BLOCKER_PATTERNS.some((pattern) => pattern.test(sentence))
        && !RESOLVED_PATTERNS.some((pattern) => pattern.test(sentence))
      ) {
        discoveredBlockers.push(truncateInline(sentence, 100));
        if (discoveredBlockers.length >= 2) {
          break;
        }
      }
    }
    if (discoveredBlockers.length > 0) {
      const nextBlockers = mergeUniqueTail(current.blockers, discoveredBlockers, MAX_BLOCKERS_PER_STATE);
      const blockersChanged = nextBlockers.length !== current.blockers.length
        || nextBlockers.some((item, idx) => item !== current.blockers[idx]);
      if (blockersChanged) {
        statePatch = { blockers: nextBlockers };
      }
    }
  }

  if (!statePatch && durableFacts.length === 0) {
    return null;
  }

  return {
    episodeSummary: '',
    ...(statePatch ? { statePatch } : {}),
    ...(durableFacts.length > 0 ? { durableFacts } : {}),
  };
}

function hasPersistablePlanContent(plan: BotConsolidationPlan | null | undefined): plan is BotConsolidationPlan {
  if (!plan) {
    return false;
  }
  return Boolean(
    plan.episodeSummary.trim()
    || plan.statePatch
    || (plan.durableFacts && plan.durableFacts.length > 0)
    || (plan.invalidatedRecordIds && plan.invalidatedRecordIds.length > 0),
  );
}

function applySafeWorkingStatePatch(
  bot: BotRecord,
  patch: PatchBotWorkingStateInput,
  expectedWorkingState: BotWorkingState,
): boolean {
  const current: BotWorkingState = bot.workingState;
  const candidate: PatchBotWorkingStateInput = {};
  if (patch.activeGoals !== undefined) {
    const trimmed = patch.activeGoals.map((item) => item.trim()).filter(Boolean).slice(0, MAX_GOALS_PER_STATE);
    if (
      trimmed.length !== current.activeGoals.length
      || trimmed.some((item, idx) => item !== current.activeGoals[idx])
    ) {
      candidate.activeGoals = trimmed;
    }
  }
  if (patch.blockers !== undefined) {
    const trimmed = patch.blockers.map((item) => item.trim()).filter(Boolean).slice(0, MAX_BLOCKERS_PER_STATE);
    if (
      trimmed.length !== current.blockers.length
      || trimmed.some((item, idx) => item !== current.blockers[idx])
    ) {
      candidate.blockers = trimmed;
    }
  }
  if (patch.nextWakeupNote !== undefined) {
    const trimmed = patch.nextWakeupNote.trim();
    if (trimmed !== current.nextWakeupNote.trim()) {
      candidate.nextWakeupNote = trimmed;
    }
  }

  if (
    candidate.activeGoals === undefined
    && candidate.blockers === undefined
    && candidate.nextWakeupNote === undefined
  ) {
    return false;
  }

  try {
    botsService.patchWorkingState(bot.botId, candidate, { expectedWorkingState });
    return true;
  } catch (error) {
    if (error instanceof AppError && error.code === 'BOT_WORKING_STATE_CONFLICT') {
      console.info('[BotAutoConsolidator] Skipped stale workbench patch after concurrent foreground update:', {
        botId: bot.botId,
      });
      return false;
    }
    if (error instanceof AppError && error.code === 'BOT_WORKING_STATE_TOO_LARGE') {
      console.warn('[BotAutoConsolidator] Skipped workbench patch exceeding 2048-byte ceiling:', {
        botId: bot.botId,
        error: error.message,
      });
      return false;
    }
    // Disk/DB write failures (e.g. BOT_WORKSPACE_WRITE_FAILED) must abort consolidation so the
    // session cursor is NOT advanced and the update can be retried once disk recovers.
    throw error;
  }
}

type ResumablePendingBatch = {
  pending: PersistedPendingConsolidation;
  /** Exclusive end of the checkpointed batch inside the current history. */
  endIndex: number;
};

/**
 * Matches a checkpointed batch against the current history. The batch is resumable only when the
 * history merely grew after the checkpoint: the key prefix belongs to this Bot/session, the batch
 * starts exactly where the cursor resolves, and the original `[startIndex, endIndex)` slice still
 * hashes to the original signature. Anything else means history was rewritten, edited, or
 * truncated, so the stale plan must not be replayed onto different messages.
 */
function resolveResumablePendingBatch(
  allMessages: NormalizedMessage[],
  previousCursor: PersistedConsolidationCursor | null,
  botId: string,
  sessionId: string,
  startIndex: number,
): ResumablePendingBatch | null {
  const pending = previousCursor?.pending;
  if (!pending) {
    return null;
  }
  const match = /:(\d+):(\d+):([0-9a-f]{16})$/.exec(pending.baseOpKey);
  const batchStartIndex = match ? Number(match[1]) : Number.NaN;
  const batchEndIndex = match ? Number(match[2]) : Number.NaN;
  const historyIntact = Boolean(
    match
    && pending.baseOpKey.startsWith(`consolidate:${botId}:${sessionId}:`)
    && batchStartIndex === startIndex
    && batchEndIndex > batchStartIndex
    && batchEndIndex <= allMessages.length
    && buildDeltaSignature(allMessages.slice(batchStartIndex, batchEndIndex)) === match[3],
  );
  if (!historyIntact) {
    console.info('[BotAutoConsolidator] Discarded consolidation checkpoint because history changed since extraction:', {
      botId,
      sessionId,
    });
    return null;
  }
  return { pending, endIndex: batchEndIndex };
}

/**
 * Creates a `BotAutoConsolidator` instance wired into `createBotsRuntime`.
 */
export function createBotAutoConsolidator(
  options: BotAutoConsolidatorOptions = {},
): BotAutoConsolidator {
  const idleDelayMs = Math.max(0, options.idleDelayMs ?? DEFAULT_BOT_IDLE_CONSOLIDATION_MS);
  const runRegistry = options.runRegistry ?? botRunRegistry;
  const memoryManager = options.memoryManager ?? botMemoryManager;
  const isSessionBusy = options.isSessionBusy ?? (() => false);
  const fetchSessionMessages = options.fetchSessionMessages
    ?? (async (sessionId: string) => {
      const history = await sessionsService.fetchHistory(sessionId);
      return history.messages;
    });
  const lastExtractionMetaBySession = new Map<string, {
    provider: string;
    model: string | null;
    durationMs: number;
    usage: BotActivityUsage | null;
  }>();
  const extractor = options.extractor ?? createAgentConsolidationExtractor({
    runPrompt: options.runAgentPrompt,
    fallbackExtractor: defaultExtractConsolidationPlan,
    timeoutMs: options.agentTimeoutMs,
    onPromptUsage: (meta) => {
      lastExtractionMetaBySession.set(meta.sessionId, {
        provider: meta.provider,
        model: meta.model,
        durationMs: meta.durationMs,
        usage: meta.usage,
      });
    },
  });
  const nowFn = options.now ?? (() => new Date());

  const idleTimersBySessionId = new Map<string, {
    botId: string;
    sessionId: string;
    timer: ReturnType<typeof setTimeout>;
  }>();
  const activeRunsByBotId = new Map<string, { generation: number; controller: AbortController; sessionId: string }>();
  const generationByBotId = new Map<string, number>();
  const cursorBySessionId = new Map<string, PersistedConsolidationCursor>();
  let disposed = false;

  const nextGeneration = (botId: string): number => {
    const next = (generationByBotId.get(botId) ?? 0) + 1;
    generationByBotId.set(botId, next);
    return next;
  };

  const clearSessionIdleTimer = (sessionId: string): boolean => {
    const pending = idleTimersBySessionId.get(sessionId);
    if (!pending) {
      return false;
    }
    clearTimeout(pending.timer);
    idleTimersBySessionId.delete(sessionId);
    return true;
  };

  const clearBotIdleTimers = (botId: string, onlySessionId?: string): boolean => {
    if (onlySessionId) {
      return clearSessionIdleTimer(onlySessionId);
    }
    let clearedAny = false;
    for (const [sid, entry] of idleTimersBySessionId.entries()) {
      if (entry.botId === botId) {
        clearTimeout(entry.timer);
        idleTimersBySessionId.delete(sid);
        clearedAny = true;
      }
    }
    return clearedAny;
  };

  const loadSessionCursor = (
    projectPath: string,
    sessionId: string,
  ): PersistedConsolidationCursor | null => {
    const persisted = botWorkspaceStore.readConsolidationCursor(projectPath, sessionId);
    if (persisted) {
      cursorBySessionId.set(sessionId, persisted);
      return persisted;
    }
    return cursorBySessionId.get(sessionId) ?? null;
  };

  const persistCursor = (
    projectPath: string,
    sessionId: string,
    cursor: PersistedConsolidationCursor,
  ): void => {
    // The in-memory cursor only moves once the on-disk JSON is confirmed. A thrown write error and
    // a `false` result both fail the run, leaving the previous disk state (including any pending
    // checkpoint) intact so the next run retries instead of silently skipping the batch.
    const written = botWorkspaceStore.writeConsolidationCursor(projectPath, sessionId, cursor, {
      throwOnError: true,
    });
    if (!written) {
      throw new AppError(`Failed to persist consolidation cursor for session "${sessionId}".`, {
        code: 'BOT_WORKSPACE_WRITE_FAILED',
        statusCode: 500,
      });
    }
    cursorBySessionId.set(sessionId, cursor);
  };

  const savePendingConsolidation = (
    projectPath: string,
    sessionId: string,
    previousCursor: PersistedConsolidationCursor | null,
    pending: PersistedPendingConsolidation,
    timestampMs: number,
  ): void => {
    persistCursor(projectPath, sessionId, {
      processedCount: previousCursor?.processedCount ?? 0,
      lastMessageKey: previousCursor?.lastMessageKey ?? '',
      updatedAtMs: timestampMs,
      pending,
    });
  };

  /** Commits `messages` as fully consolidated and returns the persisted cursor (null when empty). */
  const saveSessionCursor = (
    projectPath: string,
    sessionId: string,
    messages: NormalizedMessage[],
    timestampMs: number,
  ): PersistedConsolidationCursor | null => {
    const lastMsg = messages[messages.length - 1];
    if (!lastMsg) {
      return null;
    }
    const committedCursor: PersistedConsolidationCursor = {
      processedCount: messages.length,
      lastMessageKey: buildMessageStableKey(lastMsg),
      updatedAtMs: timestampMs,
    };
    persistCursor(projectPath, sessionId, committedCursor);
    return committedCursor;
  };

  const resolveDeltaStartIndex = (
    allMessages: NormalizedMessage[],
    previousCursor: PersistedConsolidationCursor | null,
  ): number => {
    if (!previousCursor || allMessages.length === 0) {
      return 0;
    }
    if (
      previousCursor.processedCount > 0
      && previousCursor.processedCount <= allMessages.length
      && buildMessageStableKey(allMessages[previousCursor.processedCount - 1]!) === previousCursor.lastMessageKey
    ) {
      return previousCursor.processedCount;
    }
    // Locate the anchor message key if earlier history rows were compacted or truncated.
    for (let idx = allMessages.length - 1; idx >= 0; idx -= 1) {
      if (buildMessageStableKey(allMessages[idx]!) === previousCursor.lastMessageKey) {
        return idx + 1;
      }
    }
    return 0;
  };

  const isStale = (
    botId: string,
    myGeneration: number,
    signal: AbortSignal,
    allowWhileBotLocked: boolean,
  ): boolean => (
    signal.aborted
    || generationByBotId.get(botId) !== myGeneration
    || (!allowWhileBotLocked && runRegistry.isBotRunning(botId))
  );

  const shouldRetry = (result: BotConsolidationResult, remaining: BoundaryAttempts): boolean => (
    remaining.extraction > 0 && remaining.other > 0
    && !disposed && !idleTimersBySessionId.has(result.sessionId)
    && (result.status === 'failed'
      || (result.status === 'preempted' && result.reason !== 'session_cancelled')
      || (result.status === 'skipped' && result.reason === 'bot_or_session_busy'))
  );

  const scheduleIdleTimerInternal = (botId: string, sessionId: string, delayMs: number, remaining?: BoundaryAttempts): void => {
    clearSessionIdleTimer(sessionId);
    const timer = setTimeout(() => {
      idleTimersBySessionId.delete(sessionId);
      // If another session of the same Bot is actively running or consolidating, re-queue
      // this session instead of dropping its consolidation work permanently (P2-1).
      if (
        runRegistry.isBotRunning(botId)
        || activeRunsByBotId.has(botId)
        || isSessionBusy(sessionId)
      ) {
        scheduleIdleTimerInternal(botId, sessionId, Math.max(idleDelayMs, 50), remaining);
        return;
      }
      void runConsolidation(botId, sessionId, 'idle', { remaining }).then((result) => {
        // A replaced IM session may never receive another turn. Keep boundary retries
        // bounded, without replacing a newer debounce or reviving a cancelled session.
        if (remaining && shouldRetry(result, remaining)) {
          scheduleIdleTimerInternal(botId, sessionId, idleDelayMs, remaining);
        }
      });
    }, delayMs);
    if (typeof timer.unref === 'function') {
      timer.unref();
    }
    idleTimersBySessionId.set(sessionId, { botId, sessionId, timer });
  };

  const runConsolidation = async (
    botId: string,
    sessionId: string,
    trigger: BotConsolidationTrigger,
    runOptions: { allowWhileBotLocked?: boolean; remaining?: BoundaryAttempts } = {},
  ): Promise<BotConsolidationResult> => {
    const allowWhileBotLocked = runOptions.allowWhileBotLocked === true;
    clearSessionIdleTimer(sessionId);

    if ((!allowWhileBotLocked && runRegistry.isBotRunning(botId)) || isSessionBusy(sessionId)) {
      const skipped: BotConsolidationResult = {
        status: 'skipped',
        botId,
        sessionId,
        trigger,
        reason: 'bot_or_session_busy',
      };
      options.onConsolidated?.(skipped);
      return skipped;
    }

    const bot = botsService.getBotById(botId);
    if (!bot || bot.status !== 'active' || isRetiredProvider(bot.defaultProvider) || isProjectForceDeleting(bot.projectPath)) {
      const skipped: BotConsolidationResult = {
        status: 'skipped',
        botId,
        sessionId,
        trigger,
        reason: 'bot_inactive_or_deleting',
      };
      options.onConsolidated?.(skipped);
      return skipped;
    }

    // Abort any older background consolidation for the same Bot before starting a fresh one.
    const previousActive = activeRunsByBotId.get(botId);
    if (previousActive) {
      previousActive.controller.abort();
      activeRunsByBotId.delete(botId);
    }

    const myGeneration = nextGeneration(botId);
    const controller = new AbortController();
    activeRunsByBotId.set(botId, { generation: myGeneration, controller, sessionId });

    const emitPreempted = (reason: string): BotConsolidationResult => {
      const preempted: BotConsolidationResult = {
        status: 'preempted',
        botId,
        sessionId,
        trigger,
        reason: controller.signal.reason === 'session_cancelled' ? 'session_cancelled' : reason,
      };
      options.onConsolidated?.(preempted);
      return preempted;
    };

    // Persists one extraction batch — episode entry, episodic ledger record, workbench patch, and
    // durable facts — under opIds derived from `batch.baseOpKey`, checkpointing a fresh plan before
    // the first write. Replaying a checkpointed batch and landing a freshly extracted one both go
    // through here so the preemption gates stay identical.
    const persistBatch = async (batch: {
      plan: BotConsolidationPlan;
      baseOpKey: string;
      effectiveTimestamp: Date;
      effectiveDateKey: string;
      effectiveTrigger: BotConsolidationTrigger;
      /** CAS snapshot taken when the plan was extracted. */
      baselineWorkingState: BotWorkingState;
      /** Omitted when replaying a batch that was already checkpointed. */
      newCheckpoint?: {
        previousCursor: PersistedConsolidationCursor | null;
        pending: PersistedPendingConsolidation;
      };
    }): Promise<
      | { preempted: true; reason: string }
      | {
        preempted: false;
        bot: BotRecord;
        episodeWritten: boolean;
        stateUpdated: boolean;
        durableFactsWritten: number;
        candidatesStaged: number;
        invalidatedFactsCount: number;
      }
    > => {
      // Re-extraction can change the summary, tags and facts for the same operation IDs.
      // Replay the original payloads through retain so interrupted mirrors are repaired too.
      const committed = await memoryManager.readCommittedBatch(botId, sessionId, batch.baseOpKey);
      // Final re-verification right before persisting to disk/DB.
      const freshBot = botsService.getBotById(botId);
      if (
        !freshBot
        || freshBot.status !== 'active'
        || isProjectForceDeleting(freshBot.projectPath)
        || isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)
      ) {
        return { preempted: true, reason: 'preempted_before_persist' };
      }

      const { plan, baseOpKey, effectiveTimestamp, effectiveDateKey, effectiveTrigger } = batch;

      // Persist extraction checkpoint BEFORE mutating episode logs, ledger, or workbench so any
      // subsequent disk failure can be safely retried across days/restarts with identical opIds.
      if (batch.newCheckpoint) {
        savePendingConsolidation(
          freshBot.projectPath,
          sessionId,
          batch.newCheckpoint.previousCursor,
          batch.newCheckpoint.pending,
          effectiveTimestamp.getTime(),
        );
      }

      const trimmedEpisodeSummary = plan.episodeSummary.trim();
      const episodeWritten = Boolean(trimmedEpisodeSummary)
        && !committed
        && botWorkspaceStore.appendEpisodeEntry(
          freshBot.projectPath,
          freshBot.name,
          {
            opId: `${baseOpKey}:episode`,
            dateKey: effectiveDateKey,
            timestamp: effectiveTimestamp,
            trigger: effectiveTrigger,
            sessionId,
            summary: trimmedEpisodeSummary,
            bullets: plan.episodeBullets ?? [],
          },
        );

      // Session handoffs live solely in `.bot/episodes/YYYY-MM-DD.md` for short-window continuity
      // and never double-write `episodic` entries into the permanent long-term memory ledger.
      // (Only replay `committed.episode` if a legacy pre-upgrade checkpoint already wrote one.)
      if (committed?.episode) {
        await memoryManager.retain(committed.episode);
        if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
          return { preempted: true, reason: 'preempted_after_episodic_retain' };
        }
      }

      const stateUpdated = plan.statePatch
        ? applySafeWorkingStatePatch(freshBot, plan.statePatch, batch.baselineWorkingState)
        : false;

      const durableFacts = (plan.durableFacts ?? [])
        .map((fact) => ({
          ...fact,
          content: fact.content.trim(),
        }))
        .filter((fact) => (
          fact.content.length > 0
          && fact.trustLevel !== 'untrusted_fallback'
          && (fact.importance ?? 4) >= 4
        ));

      const freshPersonaText = botsService.getMemoryPersona(freshBot);

      let durableFactsWritten = 0;
      let candidatesStaged = 0;
      const committedFacts = committed?.facts ?? [];
      for (const committedFact of committedFacts) {
        if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
          return { preempted: true, reason: 'preempted_during_fact_persist' };
        }
        await memoryManager.retain(committedFact);
        durableFactsWritten += 1;
        recordBotMetric('memory.write.auto_consolidator', { botId: freshBot.botId });
      }
      // Allocate contiguous `fact:<slot>` opIds so skipping a duplicate or staging a candidate
      // never leaves a gap that would truncate `readCommittedBatch` on cursorless crash recovery.
      let nextFactSlot = committedFacts.length;
      for (let idx = committedFacts.length; idx < durableFacts.length; idx++) {
        if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
          return { preempted: true, reason: 'preempted_during_fact_persist' };
        }
        const fact = durableFacts[idx]!;
        if (isBotMemoryExpired(fact.validUntilMs, batch.effectiveTimestamp.getTime()) || isBotMemoryExpired(fact.validUntilMs)) {
          continue;
        }
        const factContent = truncateInline(fact.content, 480);
        const factImportance = Math.min(5, Math.max(4, fact.importance ?? 4));
        const admission = evaluateLongTermMemoryAdmission({
          content: factContent,
          category: fact.category,
          importance: factImportance,
          sourceType: 'auto_consolidator',
          trustLevel: fact.trustLevel ?? 'inferred',
          supersedesRecordId: fact.supersedesRecordId,
        });
        if (admission.action === 'reject') {
          continue;
        }
        if (admission.action === 'stage') {
          const activeSnapshot = await memoryManager.listRecords(freshBot.botId, {
            includeInvalidated: false,
            tiers: ['semantic'],
            limit: 200,
          });
          if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
            return { preempted: true, reason: 'preempted_during_fact_persist' };
          }
          const dupBeforeStage = findSemanticMemoryDuplicateReason(factContent, {
            personaText: freshPersonaText,
            activeRecords: activeSnapshot.records,
          });
          if (dupBeforeStage) {
            continue;
          }
          const observed = observeMemoryCandidate(
            freshBot.projectPath,
            {
              content: factContent,
              category: fact.category,
              importance: factImportance,
              tags: fact.tags ?? ['auto-consolidated', effectiveTrigger],
              sourceType: 'auto_consolidator',
              sourceSessionId: sessionId,
              evidenceNote: `后台增量整理 (${effectiveTrigger})`,
              ...(fact.slotKey ? { slotKey: fact.slotKey } : {}),
              ...(fact.validUntilMs !== undefined ? { validUntilMs: fact.validUntilMs } : {}),
            },
            batch.effectiveTimestamp.getTime(),
          );
          if (!observed) {
            continue;
          }
          if (observed.shouldAutoPromote && !isBotMemoryExpired(observed.candidate.validUntilMs)) {
            try {
              await memoryManager.retain({
                botId: freshBot.botId,
                opId: `${baseOpKey}:fact:${nextFactSlot}`,
                tier: 'semantic',
                category: observed.candidate.category,
                content: observed.candidate.content,
                importance: Math.min(5, Math.max(4, observed.candidate.importance)),
                tags: Array.from(new Set([...observed.candidate.tags, 'rehearsed-promoted'])),
                sourceSessionId: sessionId,
                sourceType: 'candidate_promotion',
                principal: 'system:consolidator',
                trustLevel: 'inferred',
                evidenceNote: '跨会话多次复现自动晋升',
                ...(observed.candidate.slotKey ? { slotKey: observed.candidate.slotKey } : {}),
                ...(observed.candidate.validUntilMs !== undefined ? { validUntilMs: observed.candidate.validUntilMs } : {}),
                rejectNearDuplicates: true,
                personaText: freshPersonaText,
              });
              removeMemoryCandidates(freshBot.projectPath, [observed.candidate.id]);
              nextFactSlot += 1;
              durableFactsWritten += 1;
              recordBotMetric('memory.write.auto_consolidator', { botId: freshBot.botId });
            } catch (error) {
              if (
                error instanceof AppError
                && (error.code === 'BOT_MEMORY_DUPLICATE_FACT' || error.code === 'BOT_MEMORY_DUPLICATES_PERSONA')
              ) {
                removeMemoryCandidates(freshBot.projectPath, [observed.candidate.id]);
                continue;
              }
              throw error;
            }
          } else {
            candidatesStaged += 1;
          }
          continue;
        }

        // `memoryManager.retain` atomically appends to `ledger.jsonl`, mirrors `semantic` facts
        // into `MEMORY.md` with `<!-- mem:<recordId> -->`, and refreshes `.bot/index.db`.
        try {
          await memoryManager.retain({
            botId: freshBot.botId,
            opId: `${baseOpKey}:fact:${nextFactSlot}`,
            tier: 'semantic',
            category: fact.category,
            content: factContent,
            // Preserve Batch 3 safety invariant: background consolidation caps persisted importance at 4
            // so it never crowds out user/MCP importance=5 high-watermark protection slots.
            importance: Math.min(4, factImportance),
            tags: fact.tags ?? ['auto-consolidated', effectiveTrigger],
            sourceSessionId: sessionId,
            sourceType: 'auto_consolidator',
            principal: 'system:consolidator',
            trustLevel: fact.trustLevel ?? 'inferred',
            ...(fact.slotKey ? { slotKey: fact.slotKey } : {}),
            ...(fact.validUntilMs !== undefined ? { validUntilMs: fact.validUntilMs } : {}),
            ...(fact.supersedesRecordId ? { supersedesRecordId: fact.supersedesRecordId } : {}),
            rejectNearDuplicates: true,
            personaText: freshPersonaText,
          });
          nextFactSlot += 1;
          durableFactsWritten += 1;
          recordBotMetric('memory.write.auto_consolidator', { botId: freshBot.botId });
        } catch (error) {
          if (
            error instanceof AppError
            && (error.code === 'BOT_MEMORY_DUPLICATE_FACT' || error.code === 'BOT_MEMORY_DUPLICATES_PERSONA')
          ) {
            // Skip duplicate or persona-polluting fact without consuming a slot or aborting remaining facts.
            continue;
          }
          throw error;
        }
      }

      const invalidatedIds = (plan.invalidatedRecordIds ?? [])
        .map((id) => id.trim())
        .filter(Boolean);
      let invalidatedFactsCount = 0;
      const invalidationCount = Math.max(invalidatedIds.length, committed?.invalidations?.length ?? 0);
      for (let idx = 0; idx < invalidationCount; idx++) {
        if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
          return { preempted: true, reason: 'preempted_during_fact_invalidation' };
        }
        const committedInv = committed?.invalidations?.[idx];
        const targetRecordId = committedInv
          ? (committedInv.targetRecordId ?? committedInv.recordId)
          : invalidatedIds[idx]!;
        await memoryManager.invalidate({
          botId: freshBot.botId,
          opId: committedInv?.opId ?? `${baseOpKey}:invalidate:${idx}`,
          targetRecordId,
          sourceSessionId: sessionId,
        });
        invalidatedFactsCount += 1;
      }

      return {
        preempted: false,
        bot: freshBot,
        episodeWritten,
        stateUpdated,
        durableFactsWritten,
        candidatesStaged,
        invalidatedFactsCount,
      };
    };

    let failureKind: keyof BoundaryAttempts = 'other';
    try {
      const allMessages = await fetchSessionMessages(sessionId);
      if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
        return emitPreempted('preempted_after_history_fetch');
      }

      const previousCursor = loadSessionCursor(bot.projectPath, sessionId);
      const startIndex = resolveDeltaStartIndex(allMessages, previousCursor);
      if (startIndex >= allMessages.length) {
        const skipped: BotConsolidationResult = {
          status: 'skipped',
          botId,
          sessionId,
          trigger,
          reason: 'no_new_messages',
        };
        options.onConsolidated?.(skipped);
        return skipped;
      }

      const totals = {
        episodeWritten: false,
        stateUpdated: false,
        durableFactsWritten: 0,
        candidatesStaged: 0,
        invalidatedFactsCount: 0,
      };
      let extractionBot: BotRecord = bot;

      // A stranded checkpoint whose batch is still intact at its original position is replayed
      // first (original date, trigger, baseline and opIds), so those messages are neither
      // re-distilled nor duplicated; only what was appended afterwards is extracted afresh.
      const resumable = resolveResumablePendingBatch(allMessages, previousCursor, botId, sessionId, startIndex);
      let nextStartIndex = startIndex;
      let committedCursor = previousCursor;
      if (resumable) {
        const { pending, endIndex } = resumable;
        const replayed = await persistBatch({
          plan: pending.plan,
          baseOpKey: pending.baseOpKey,
          effectiveTimestamp: new Date(pending.timestampMs),
          effectiveDateKey: pending.dateKey,
          effectiveTrigger: pending.trigger,
          baselineWorkingState: pending.baselineWorkingState,
        });
        if (replayed.preempted) {
          return emitPreempted(replayed.reason);
        }
        totals.episodeWritten = totals.episodeWritten || replayed.episodeWritten;
        totals.stateUpdated = totals.stateUpdated || replayed.stateUpdated;
        totals.durableFactsWritten += replayed.durableFactsWritten;
        totals.candidatesStaged += replayed.candidatesStaged;
        totals.invalidatedFactsCount += replayed.invalidatedFactsCount;
        // The replay may have patched the workbench: re-read the Bot so the next extraction and its
        // CAS baseline start from the state the replayed batch left behind.
        extractionBot = botsService.getBotById(botId) ?? replayed.bot;
        nextStartIndex = endIndex;

        if (endIndex < allMessages.length) {
          // Commit the replayed boundary before touching appended messages, so the next checkpoint
          // is anchored here and a later retry resumes from it instead of replaying again. When the
          // batch already covers the whole history the final cursor commit below is enough.
          if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
            return emitPreempted('preempted_before_cursor_commit');
          }
          committedCursor = saveSessionCursor(
            extractionBot.projectPath,
            sessionId,
            allMessages.slice(0, endIndex),
            nowFn().getTime(),
          ) ?? committedCursor;
          // Appended messages belong to a new extraction batch after the replay commits.
          if (runOptions.remaining) {
            runOptions.remaining.extraction = MAX_IDLE_EXTRACTION_FAILURES_BEFORE_FALLBACK;
          }
        }
      }

      let extracted = false;
      if (nextStartIndex < allMessages.length) {
        // Ensure any hand-edited MEMORY.md bullets have anchored recordIds before extraction
        // so the extractor can safely supersede or invalidate them by ID.
        await memoryManager.reconcileWorkspaceMemoryFile(extractionBot.botId);
        if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
          return emitPreempted('preempted_before_extraction');
        }
        const deltaMessages = allMessages.slice(nextStartIndex);
        const { alreadyPatchedState, retainedMemoriesInDelta } = collectToolSummary(deltaMessages);
        let scheduledJobsSummary: string[] = [];
        try {
          scheduledJobsSummary = scheduledJobsDb
            .listByBotId(extractionBot.botId)
            .slice(0, 8)
            .map((job) => `${job.name} (${job.enabled ? 'enabled' : 'disabled'}, ${job.run_at ? `once at ${job.run_at}` : `cron: ${job.cron_expression} ${job.timezone}`})`);
        } catch (error) {
          console.warn('[BotConsolidation] Cannot list scheduled jobs:', botId, error);
        }

        let recalledMemories: BotConsolidationContext['recalledMemories'] = [];
        const recallQuery = buildConsolidationRecallQuery(deltaMessages);
        if (recallQuery) {
          try {
            const hits = await memoryManager.recall({
              botId: extractionBot.botId,
              query: recallQuery,
              tiers: ['semantic'],
              limit: 8,
              ledgerOnly: true,
              trackUsage: false,
              signal: controller.signal,
            });
            recalledMemories = hits
              .filter((hit) => hit.tier === 'semantic' && !hit.recordId.startsWith('md:'))
              .map((hit) => ({
                recordId: hit.recordId,
                category: hit.category,
                importance: hit.importance,
                content: hit.content,
              }));
          } catch (error) {
            if (!controller.signal.aborted) {
              console.warn('[BotConsolidation] Cannot recall memories:', botId, error);
            }
          }
        }
        if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
          return emitPreempted('preempted_before_extraction');
        }

        // A failed counter write must not erase an attempt or advance the message cursor.
        const remaining = runOptions.remaining;
        const priorFailures = Math.max(
          committedCursor?.consecutiveFailures ?? 0,
          remaining ? MAX_IDLE_EXTRACTION_FAILURES_BEFORE_FALLBACK - remaining.extraction : 0,
        );
        if (remaining) remaining.extraction = MAX_IDLE_EXTRACTION_FAILURES_BEFORE_FALLBACK - priorFailures;
        const allowFallback = trigger === 'rotation'
          || priorFailures + 1 >= MAX_IDLE_EXTRACTION_FAILURES_BEFORE_FALLBACK;

        const negativeExamples = await memoryManager.listRecentUserNegativeExamples(
          extractionBot.botId,
          8,
        );
        if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
          return emitPreempted('preempted_before_extraction');
        }

        let plan: BotConsolidationPlan | null;
        try {
          plan = await extractor(
            {
              bot: extractionBot,
              sessionId,
              trigger,
              messages: deltaMessages,
              alreadyPatchedStateInDelta: alreadyPatchedState,
              retainedMemoriesInDelta,
              scheduledJobsSummary,
              recalledMemories,
              negativeExamples,
              allowFallback,
            },
            controller.signal,
          );
        } catch (extractError) {
          failureKind = 'extraction';
          if (
            !allowFallback
            && !isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)
          ) {
            try {
              persistCursor(extractionBot.projectPath, sessionId, {
                processedCount: committedCursor?.processedCount ?? 0,
                lastMessageKey: committedCursor?.lastMessageKey ?? '',
                updatedAtMs: nowFn().getTime(),
                ...(committedCursor?.pending ? { pending: committedCursor.pending } : {}),
                consecutiveFailures: priorFailures + 1,
              });
            } catch {
              console.warn('[BotAutoConsolidator] Could not persist the extraction failure count.');
            }
          }
          throw extractError;
        }

        if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
          return emitPreempted('preempted_after_extraction');
        }

        // Enforce server-side persona & near-duplicate filtering on extracted `durableFacts` BEFORE
        // checkpointing so neither LLM oversights nor the rule-based fallback duplicate `AGENTS.md`
        // or existing long-term memories, while keeping `fact:0..N` ledger opId slots contiguous.
        if (plan?.durableFacts && plan.durableFacts.length > 0) {
          const personaText = botsService.getMemoryPersona(extractionBot);
          const trackedActive: Array<{ recordId: string; content: string }> = [];
          while (true) {
            const page = await memoryManager.listRecords(extractionBot.botId, {
              includeInvalidated: false,
              tiers: ['semantic'],
              limit: 200,
              offset: trackedActive.length,
            });
            if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
              return emitPreempted('preempted_after_extraction');
            }
            trackedActive.push(...page.records);
            if (!page.records.length || trackedActive.length >= page.total) break;
          }
          const acceptedFacts: BotConsolidationFact[] = [];
          for (const rawFact of plan.durableFacts) {
            const cleanedContent = stripLeadingMemoryDiaryDate(rawFact.content);
            if (!cleanedContent) {
              continue;
            }
            const compareRecords = rawFact.supersedesRecordId
              ? trackedActive.filter((rec) => rec.recordId !== rawFact.supersedesRecordId)
              : trackedActive;
            const dup = findSemanticMemoryDuplicateReason(cleanedContent, {
              personaText,
              activeRecords: compareRecords,
            });
            if (dup) {
              continue;
            }
            acceptedFacts.push({ ...rawFact, content: cleanedContent });
            if (rawFact.supersedesRecordId) {
              const supersededIdx = trackedActive.findIndex((rec) => rec.recordId === rawFact.supersedesRecordId);
              if (supersededIdx >= 0) {
                trackedActive.splice(supersededIdx, 1);
              }
            }
            trackedActive.push({
              recordId: `pending:${acceptedFacts.length}`,
              content: cleanedContent,
            });
          }
          plan = {
            ...plan,
            durableFacts: acceptedFacts.length > 0 ? acceptedFacts : undefined,
          };
        }

        const effectiveTimestamp = nowFn();
        // Nothing substantive: fall through and still advance the cursor so trivial turns are not re-scanned.
        if (hasPersistablePlanContent(plan)) {
          extracted = true;
          const effectiveDateKey = formatEpisodeDateKey(effectiveTimestamp);
          const baseOpKey = `consolidate:${botId}:${sessionId}:${nextStartIndex}:${allMessages.length}:${buildDeltaSignature(deltaMessages)}`;
          // Snapshot the working state seen at extraction start for CAS verification (P1-4).
          const baselineWorkingState: BotWorkingState = {
            activeGoals: [...extractionBot.workingState.activeGoals],
            blockers: [...extractionBot.workingState.blockers],
            nextWakeupNote: extractionBot.workingState.nextWakeupNote,
          };
          const persisted = await persistBatch({
            plan,
            baseOpKey,
            effectiveTimestamp,
            effectiveDateKey,
            effectiveTrigger: trigger,
            baselineWorkingState,
            newCheckpoint: {
              previousCursor: committedCursor,
              pending: {
                baseOpKey,
                dateKey: effectiveDateKey,
                timestampMs: effectiveTimestamp.getTime(),
                trigger,
                plan,
                baselineWorkingState,
              },
            },
          });
          if (persisted.preempted) {
            return emitPreempted(persisted.reason);
          }
          totals.episodeWritten = totals.episodeWritten || persisted.episodeWritten;
          totals.stateUpdated = totals.stateUpdated || persisted.stateUpdated;
          totals.durableFactsWritten += persisted.durableFactsWritten;
          totals.candidatesStaged += persisted.candidatesStaged;
          totals.invalidatedFactsCount += persisted.invalidatedFactsCount;
        }
      }

      // Final preemption gate before committing the cursor: partial runs must never advance cursor.
      if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
        return emitPreempted('preempted_before_cursor_commit');
      }

      saveSessionCursor(extractionBot.projectPath, sessionId, allMessages, nowFn().getTime());

      const extractionMeta = lastExtractionMetaBySession.get(sessionId) ?? null;
      lastExtractionMetaBySession.delete(sessionId);

      // Only a run that neither replayed nor extracted anything is "not substantive"; a replayed
      // batch followed by trivial appended messages still counts as consolidated.
      if (!resumable && !extracted) {
        if (extractionMeta) {
          appendBotActivity(extractionBot.projectPath, {
            botId,
            type: 'consolidation',
            status: 'skipped',
            trigger,
            atMs: nowFn().getTime(),
            durationMs: extractionMeta.durationMs,
            provider: extractionMeta.provider,
            model: extractionMeta.model,
            summary: '后台增量整理：无新增长期价值内容',
            sessionId,
            usage: extractionMeta.usage,
          });
        }
        const skipped: BotConsolidationResult = {
          status: 'skipped',
          botId,
          sessionId,
          trigger,
          reason: 'not_substantive',
        };
        options.onConsolidated?.(skipped);
        return skipped;
      }

      if (
        totals.episodeWritten
        || totals.stateUpdated
        || totals.durableFactsWritten > 0
        || totals.candidatesStaged > 0
        || totals.invalidatedFactsCount > 0
      ) {
        broadcastBotsChanged(botId, `consolidated:${trigger}`);
        const parts: string[] = [];
        if (totals.durableFactsWritten > 0) parts.push(`写入 ${totals.durableFactsWritten} 条长期记忆`);
        if (totals.candidatesStaged > 0) parts.push(`暂存 ${totals.candidatesStaged} 条待观察候选`);
        if (totals.invalidatedFactsCount > 0) parts.push(`淘汰 ${totals.invalidatedFactsCount} 条旧记忆`);
        if (totals.stateUpdated) parts.push('更新工作台');
        if (totals.episodeWritten) parts.push('写入会话交接');
        appendBotActivity(extractionBot.projectPath, {
          botId,
          type: 'consolidation',
          status: 'completed',
          trigger,
          atMs: nowFn().getTime(),
          durationMs: extractionMeta?.durationMs ?? null,
          provider: extractionMeta?.provider ?? null,
          model: extractionMeta?.model ?? null,
          summary: `后台增量整理：${parts.join('、')}`,
          sessionId,
          usage: extractionMeta?.usage ?? null,
          details: {
            episodeWritten: totals.episodeWritten,
            stateUpdated: totals.stateUpdated,
            durableFactsWritten: totals.durableFactsWritten,
            candidatesStaged: totals.candidatesStaged,
            invalidatedFactsCount: totals.invalidatedFactsCount,
          },
        });
      }

      const consolidated: BotConsolidationResult = {
        status: 'consolidated',
        botId,
        sessionId,
        trigger,
        ...totals,
      };
      options.onConsolidated?.(consolidated);
      return consolidated;
    } catch (error) {
      if (controller.signal.aborted || generationByBotId.get(botId) !== myGeneration) {
        return emitPreempted('aborted_on_preempt');
      }
      if (runOptions.remaining) runOptions.remaining[failureKind] -= 1;
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[BotAutoConsolidator] Consolidation failed:', {
        botId,
        sessionId,
        trigger,
        error: message,
      });
      const currentBot = botsService.getBotById(botId);
      if (currentBot) {
        appendBotActivity(currentBot.projectPath, {
          botId,
          type: 'consolidation',
          status: 'failed',
          trigger,
          atMs: nowFn().getTime(),
          summary: `后台增量整理失败（${trigger}）`,
          sessionId,
          error: message,
        });
      }
      const failed: BotConsolidationResult = {
        status: 'failed',
        botId,
        sessionId,
        trigger,
        reason: message,
      };
      options.onConsolidated?.(failed);
      return failed;
    } finally {
      lastExtractionMetaBySession.delete(sessionId);
      const currentActive = activeRunsByBotId.get(botId);
      if (currentActive?.generation === myGeneration) {
        activeRunsByBotId.delete(botId);
      }
    }
  };

  return {
    scheduleIdleConsolidation(botId: string, sessionId: string): void {
      if (!botId || !sessionId) {
        return;
      }
      scheduleIdleTimerInternal(botId, sessionId, idleDelayMs);
    },

    triggerImmediate(
      botId: string,
      sessionId: string,
      trigger: 'clear' | 'rotation' | 'compact',
      triggerOptions?: { allowWhileBotLocked?: boolean; rescheduleOnDefer?: boolean },
    ): Promise<BotConsolidationResult> {
      const remaining = triggerOptions?.rescheduleOnDefer
        ? { extraction: MAX_IDLE_EXTRACTION_FAILURES_BEFORE_FALLBACK, other: MAX_OTHER_BOUNDARY_FAILURES }
        : undefined;
      return runConsolidation(botId, sessionId, trigger, { ...triggerOptions, remaining }).then((result) => {
        if (remaining && shouldRetry(result, remaining)) {
          scheduleIdleTimerInternal(botId, sessionId, idleDelayMs, remaining);
        }
        return result;
      });
    },

    reanchorClearedSessionCursor(
      botId: string,
      sessionId: string,
      clearedProviderSessionId: string,
      earlierProviderSessionIds: readonly string[] = [],
    ): boolean {
      const normalizedSegmentId = clearedProviderSessionId.trim();
      if (!botId || !sessionId || !normalizedSegmentId) {
        return false;
      }
      const bot = botsService.getBotById(botId);
      if (!bot) {
        return false;
      }
      const existing = loadSessionCursor(bot.projectPath, sessionId);
      if (!existing || !existing.lastMessageKey.startsWith('id:')) {
        return false;
      }
      const rawId = existing.lastMessageKey.slice(3);
      if (
        !rawId
        || rawId.startsWith('context_cleared_')
        || rawId.startsWith(`${normalizedSegmentId}:`)
        || earlierProviderSessionIds.some((segId) => Boolean(segId) && rawId.startsWith(`${segId}:`))
      ) {
        return false;
      }
      // Drop any unpersisted pending checkpoint because its delta signature used the
      // unprefixed live IDs; re-extracting from the re-anchored cursor is lossless.
      const reanchored: PersistedConsolidationCursor = {
        processedCount: existing.processedCount,
        lastMessageKey: `id:${normalizedSegmentId}:${rawId}`,
        updatedAtMs: nowFn().getTime(),
        ...(existing.consecutiveFailures ? { consecutiveFailures: existing.consecutiveFailures } : {}),
      };
      const written = botWorkspaceStore.writeConsolidationCursor(bot.projectPath, sessionId, reanchored);
      if (!written) {
        console.warn('[BotAutoConsolidator] Failed to persist re-anchored cursor after /clear:', {
          botId,
          sessionId,
        });
        return false;
      }
      cursorBySessionId.set(sessionId, reanchored);
      return true;
    },

    preempt(botId: string, activeSessionId?: string | null): boolean {
      let preemptedAny = false;
      if (activeSessionId !== null && clearBotIdleTimers(botId, activeSessionId)) {
        preemptedAny = true;
      }
      const active = activeRunsByBotId.get(botId);
      if (active) {
        nextGeneration(botId);
        activeRunsByBotId.delete(botId);
        active.controller.abort();
        preemptedAny = true;
      }
      return preemptedAny;
    },

    cancelSession(sessionId: string, projectPath?: string): void {
      clearSessionIdleTimer(sessionId);
      for (const [botId, active] of activeRunsByBotId.entries()) {
        if (active.sessionId === sessionId) {
          nextGeneration(botId);
          activeRunsByBotId.delete(botId);
          active.controller.abort('session_cancelled');
        }
      }
      cursorBySessionId.delete(sessionId);
      if (projectPath) {
        botWorkspaceStore.deleteConsolidationCursor(projectPath, sessionId);
      }
    },

    isConsolidating(botId: string): boolean {
      return activeRunsByBotId.has(botId);
    },

    shutdown(): void {
      disposed = true;
      for (const [, entry] of idleTimersBySessionId) {
        clearTimeout(entry.timer);
      }
      idleTimersBySessionId.clear();
      for (const [botId, active] of activeRunsByBotId) {
        nextGeneration(botId);
        active.controller.abort();
      }
      activeRunsByBotId.clear();
      cursorBySessionId.clear();
    },
  };
}
