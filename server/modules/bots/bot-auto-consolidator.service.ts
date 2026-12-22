/**
 * Background auto-consolidation pipeline (`BotAutoConsolidator`) for dedicated workspace Bots:
 * - Triggered deterministically on 3 lifecycle boundaries without requiring manual user clicks:
 *   1. Interactive turn idle debounce (default 5 minutes after turn completion);
 *   2. Before/on `/clear` context reset (`onSessionInvalidated(..., 'cleared')`);
 *   3. Scheduled-job session rotation (`setScheduledJobRotationHook`).
 * - Strictly yields to foreground turns in sub-millisecond time via synchronous `preempt(botId)`
 *   (`AbortController.abort()` + generation fencing), never blocking user chat or mutating `AGENTS.md`.
 * - Persists incremental updates idempotently to `.bot/episodes/YYYY-MM-DD.md`, `.bot/STATE.md`
 *   (via `botsService.patchWorkingState`), `MEMORY.md`, and `BotMemoryManager` (`episodic` / `semantic`).
 *
 * Consumers: `bots-runtime.service.ts`, `server/modules/bots/index.ts`, and Phase 2 tests.
 */

import { createHash } from 'node:crypto';

import { isProjectForceDeleting } from '@/modules/projects/index.js';
import { sessionsService } from '@/modules/providers/index.js';
import { stripBotContextEnvelopeText } from '@/shared/bot-context-envelope.js';
import type {
  BotMemoryCategory,
  BotRecord,
  BotWorkingState,
  NormalizedMessage,
} from '@/shared/types.js';

import type { BotAgentPromptRunner } from './bot-agent-extractor.service.js';
import { createAgentConsolidationExtractor } from './bot-agent-extractor.service.js';
import type { BotMemoryManager } from './bot-memory-manager.service.js';
import { botMemoryManager } from './bot-memory-manager.service.js';
import type { BotRunRegistry } from './bot-run-registry.service.js';
import { botRunRegistry } from './bot-run-registry.service.js';
import { botWorkspaceStore, formatEpisodeDateKey } from './bot-workspace.store.js';
import type { PatchBotWorkingStateInput } from './bots.service.js';
import { botsService } from './bots.service.js';

export const DEFAULT_BOT_IDLE_CONSOLIDATION_MS = 5 * 60 * 1000;

const MAX_BULLETS_PER_EPISODE = 4;
const MAX_SUMMARY_CHARS = 220;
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

export type BotConsolidationTrigger = 'idle' | 'clear' | 'rotation';

export type BotConsolidationFact = {
  content: string;
  category: BotMemoryCategory;
  importance?: number;
  tags?: string[];
};

export type BotConsolidationPlan = {
  episodeSummary: string;
  episodeBullets?: string[];
  statePatch?: PatchBotWorkingStateInput;
  durableFacts?: BotConsolidationFact[];
};

export type BotConsolidationContext = {
  bot: BotRecord;
  sessionId: string;
  trigger: BotConsolidationTrigger;
  messages: NormalizedMessage[];
  alreadyPatchedStateInDelta: boolean;
};

export type BotConsolidationExtractor = (
  context: BotConsolidationContext,
  signal: AbortSignal,
) => Promise<BotConsolidationPlan | null> | BotConsolidationPlan | null;

export type BotConsolidationResult =
  | {
    status: 'consolidated';
    botId: string;
    sessionId: string;
    trigger: BotConsolidationTrigger;
    episodeWritten: boolean;
    stateUpdated: boolean;
    durableFactsWritten: number;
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
  /** Runs an immediate incremental consolidation (e.g. on `/clear` or scheduled session rotation). */
  triggerImmediate(
    botId: string,
    sessionId: string,
    trigger: 'clear' | 'rotation',
    options?: { allowWhileBotLocked?: boolean },
  ): Promise<BotConsolidationResult>;
  /**
   * Synchronously cancels any pending idle timer and aborts any in-flight consolidation
   * for `botId` so foreground user/scheduled turns never wait on background maintenance.
   */
  preempt(botId: string): boolean;
  /** Cancels any pending idle timer tied to `sessionId` (e.g. on session archive/delete). */
  cancelSession(sessionId: string): void;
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

function buildDeltaSignature(messages: NormalizedMessage[]): string {
  const hash = createHash('sha256');
  for (const msg of messages) {
    hash.update(msg.id || '');
    hash.update('|');
    hash.update(msg.role || '');
    hash.update('|');
    hash.update(msg.kind || '');
    hash.update('|');
    hash.update((msg.content || '').slice(0, 160));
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

function collectToolSummary(messages: NormalizedMessage[]): {
  toolCalls: number;
  alreadyPatchedState: boolean;
  distinctTools: string[];
} {
  let toolCalls = 0;
  let alreadyPatchedState = false;
  const distinctTools: string[] = [];
  const seen = new Set<string>();

  for (const msg of messages) {
    if (msg.kind !== 'tool_use' && !msg.toolName) {
      continue;
    }
    const name = (msg.toolName || '').trim();
    if (!name) {
      continue;
    }
    toolCalls += 1;
    if (name === 'bot_state_patch' || name.endsWith('__bot_state_patch')) {
      alreadyPatchedState = true;
    }
    if (!seen.has(name)) {
      seen.add(name);
      distinctTools.push(name);
    }
  }

  return { toolCalls, alreadyPatchedState, distinctTools };
}

/**
 * Default zero-dependency incremental transcript distiller.
 * Extracts a concise mid-term episode summary, conservative workbench updates,
 * and durable user preferences/rules without spawning an extra LLM call.
 */
export function defaultExtractConsolidationPlan(
  context: BotConsolidationContext,
): BotConsolidationPlan | null {
  const userTexts: string[] = [];
  const assistantTexts: string[] = [];

  for (const msg of context.messages) {
    if (msg.kind === 'thinking') {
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

  const { toolCalls, distinctTools } = collectToolSummary(context.messages);
  if (userTexts.length === 0 || (assistantTexts.length === 0 && toolCalls === 0)) {
    return null;
  }

  const firstUser = truncateInline(userTexts[0], 110);
  const lastAssistant = assistantTexts.length > 0
    ? truncateInline(assistantTexts[assistantTexts.length - 1], 140)
    : '';

  const episodeBullets: string[] = [
    `用户诉求：${firstUser}`,
  ];
  if (userTexts.length > 1) {
    episodeBullets.push(`后续跟进：${truncateInline(userTexts[userTexts.length - 1], 100)}`);
  }
  if (lastAssistant) {
    episodeBullets.push(`阶段结论：${lastAssistant}`);
  }
  if (toolCalls > 0) {
    const sampleTools = distinctTools.slice(0, 4).join(', ');
    episodeBullets.push(`执行动作：调用工具 ${toolCalls} 次（${sampleTools}）`);
  }

  const episodeSummary = truncateInline(
    lastAssistant ? `${firstUser} → ${lastAssistant}` : firstUser,
    MAX_SUMMARY_CHARS,
  );

  // Extract explicit durable preferences / rules stated by the user.
  const durableFacts: BotConsolidationFact[] = [];
  const seenFacts = new Set<string>();
  for (const text of userTexts) {
    for (const sentence of splitMeaningfulSentences(text)) {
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
      durableFacts.push({
        content: truncateInline(sentence, MAX_FACT_CHARS),
        category: 'preference',
        importance: 4,
        tags: ['auto-consolidated', context.trigger],
      });
      if (durableFacts.length >= 3) {
        break;
      }
    }
    if (durableFacts.length >= 3) {
      break;
    }
  }

  // Conservative workbench maintenance: if the Bot already updated its workbench via MCP in this
  // delta, avoid overwriting its curated goals/blockers; otherwise maintain blockers & wakeup note.
  let statePatch: PatchBotWorkingStateInput | undefined;
  if (!context.alreadyPatchedStateInDelta) {
    const current = context.bot.workingState;
    const combinedAssistant = assistantTexts.join('\n');
    const resolvedDetected = RESOLVED_PATTERNS.some((pattern) => pattern.test(combinedAssistant));

    let nextBlockers = current.blockers;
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
      nextBlockers = mergeUniqueTail(current.blockers, discoveredBlockers, MAX_BLOCKERS_PER_STATE);
    }

    const nextGoals = current.activeGoals.length === 0 && !resolvedDetected
      ? mergeUniqueTail(current.activeGoals, [truncateInline(firstUser, 90)], MAX_GOALS_PER_STATE)
      : current.activeGoals;

    const nextWakeupNote = current.nextWakeupNote.trim()
      ? current.nextWakeupNote
      : truncateInline(lastAssistant || firstUser, 140);

    const goalsChanged = nextGoals.length !== current.activeGoals.length
      || nextGoals.some((goal, idx) => goal !== current.activeGoals[idx]);
    const blockersChanged = nextBlockers.length !== current.blockers.length
      || nextBlockers.some((item, idx) => item !== current.blockers[idx]);
    const wakeupChanged = nextWakeupNote !== current.nextWakeupNote;

    if (goalsChanged || blockersChanged || wakeupChanged) {
      statePatch = {
        ...(goalsChanged ? { activeGoals: nextGoals } : {}),
        ...(blockersChanged ? { blockers: nextBlockers } : {}),
        ...(wakeupChanged ? { nextWakeupNote } : {}),
      };
    }
  }

  return {
    episodeSummary,
    episodeBullets: episodeBullets.slice(0, MAX_BULLETS_PER_EPISODE),
    ...(statePatch ? { statePatch } : {}),
    ...(durableFacts.length > 0 ? { durableFacts } : {}),
  };
}

function applySafeWorkingStatePatch(
  bot: BotRecord,
  patch: PatchBotWorkingStateInput,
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
    botsService.patchWorkingState(bot.botId, candidate);
    return true;
  } catch {
    // Respect the 2048-byte ceiling without failing episode/memory consolidation.
    return false;
  }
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
  const extractor = options.extractor ?? createAgentConsolidationExtractor({
    runPrompt: options.runAgentPrompt,
    fallbackExtractor: defaultExtractConsolidationPlan,
    timeoutMs: options.agentTimeoutMs,
  });
  const nowFn = options.now ?? (() => new Date());

  const idleTimersByBotId = new Map<string, { sessionId: string; timer: ReturnType<typeof setTimeout> }>();
  const activeRunsByBotId = new Map<string, { generation: number; controller: AbortController; sessionId: string }>();
  const generationByBotId = new Map<string, number>();
  const cursorBySessionId = new Map<string, { processedCount: number; lastSignature: string }>();

  const nextGeneration = (botId: string): number => {
    const next = (generationByBotId.get(botId) ?? 0) + 1;
    generationByBotId.set(botId, next);
    return next;
  };

  const clearIdleTimer = (botId: string): void => {
    const pending = idleTimersByBotId.get(botId);
    if (pending) {
      clearTimeout(pending.timer);
      idleTimersByBotId.delete(botId);
    }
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

  const runConsolidation = async (
    botId: string,
    sessionId: string,
    trigger: BotConsolidationTrigger,
    runOptions: { allowWhileBotLocked?: boolean } = {},
  ): Promise<BotConsolidationResult> => {
    const allowWhileBotLocked = runOptions.allowWhileBotLocked === true;
    clearIdleTimer(botId);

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
    if (!bot || bot.status !== 'active' || isProjectForceDeleting(bot.projectPath)) {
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

    try {
      const allMessages = await fetchSessionMessages(sessionId);
      if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
        const preempted: BotConsolidationResult = {
          status: 'preempted',
          botId,
          sessionId,
          trigger,
          reason: 'preempted_after_history_fetch',
        };
        options.onConsolidated?.(preempted);
        return preempted;
      }

      const previousCursor = cursorBySessionId.get(sessionId);
      const startIndex = previousCursor && previousCursor.processedCount <= allMessages.length
        ? previousCursor.processedCount
        : 0;
      const deltaMessages = allMessages.slice(startIndex);
      if (deltaMessages.length === 0) {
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

      const deltaSignature = buildDeltaSignature(deltaMessages);
      if (previousCursor && previousCursor.lastSignature === deltaSignature && startIndex === allMessages.length) {
        const skipped: BotConsolidationResult = {
          status: 'skipped',
          botId,
          sessionId,
          trigger,
          reason: 'already_consolidated',
        };
        options.onConsolidated?.(skipped);
        return skipped;
      }

      const { alreadyPatchedState } = collectToolSummary(deltaMessages);
      const plan = await extractor(
        {
          bot,
          sessionId,
          trigger,
          messages: deltaMessages,
          alreadyPatchedStateInDelta: alreadyPatchedState,
        },
        controller.signal,
      );

      if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
        const preempted: BotConsolidationResult = {
          status: 'preempted',
          botId,
          sessionId,
          trigger,
          reason: 'preempted_after_extraction',
        };
        options.onConsolidated?.(preempted);
        return preempted;
      }

      // Advance cursor even when no substantive content was found so trivial turns are not re-scanned.
      if (!plan || !plan.episodeSummary.trim()) {
        cursorBySessionId.set(sessionId, {
          processedCount: allMessages.length,
          lastSignature: deltaSignature,
        });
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

      // Final re-verification right before persisting to disk/DB.
      const freshBot = botsService.getBotById(botId);
      if (
        !freshBot
        || freshBot.status !== 'active'
        || isProjectForceDeleting(freshBot.projectPath)
        || isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)
      ) {
        const preempted: BotConsolidationResult = {
          status: 'preempted',
          botId,
          sessionId,
          trigger,
          reason: 'preempted_before_persist',
        };
        options.onConsolidated?.(preempted);
        return preempted;
      }

      const timestamp = nowFn();
      const dateKey = formatEpisodeDateKey(timestamp);
      const baseOpKey = `consolidate:${botId}:${sessionId}:${startIndex}:${allMessages.length}:${deltaSignature}`;

      const episodeWritten = botWorkspaceStore.appendEpisodeEntry(
        freshBot.projectPath,
        freshBot.name,
        {
          opId: `${baseOpKey}:episode`,
          dateKey,
          timestamp,
          trigger,
          sessionId,
          summary: plan.episodeSummary,
          bullets: plan.episodeBullets ?? [],
        },
      );

      await memoryManager.retain({
        botId: freshBot.botId,
        opId: `${baseOpKey}:episodic-ledger`,
        tier: 'episodic',
        category: 'experience',
        content: truncateInline(plan.episodeSummary, 480),
        importance: trigger === 'idle' ? 3 : 4,
        tags: ['episode', trigger, dateKey],
        sourceSessionId: sessionId,
      });

      const stateUpdated = plan.statePatch
        ? applySafeWorkingStatePatch(freshBot, plan.statePatch)
        : false;

      const durableFacts = (plan.durableFacts ?? [])
        .map((fact) => ({
          ...fact,
          content: fact.content.trim(),
        }))
        .filter((fact) => fact.content.length > 0);

      let durableFactsWritten = 0;
      if (durableFacts.length > 0 && !isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
        botWorkspaceStore.appendMemoryFacts(
          freshBot.projectPath,
          freshBot.name,
          durableFacts.map((fact) => ({
            content: fact.content,
            category: fact.category,
          })),
        );
        for (let idx = 0; idx < durableFacts.length; idx++) {
          if (isStale(botId, myGeneration, controller.signal, allowWhileBotLocked)) {
            break;
          }
          const fact = durableFacts[idx];
          await memoryManager.retain({
            botId: freshBot.botId,
            opId: `${baseOpKey}:fact:${idx}`,
            tier: 'semantic',
            category: fact.category,
            content: truncateInline(fact.content, 480),
            importance: fact.importance ?? 4,
            tags: fact.tags ?? ['auto-consolidated', trigger],
            sourceSessionId: sessionId,
          });
          durableFactsWritten += 1;
        }
      }

      cursorBySessionId.set(sessionId, {
        processedCount: allMessages.length,
        lastSignature: deltaSignature,
      });

      const consolidated: BotConsolidationResult = {
        status: 'consolidated',
        botId,
        sessionId,
        trigger,
        episodeWritten,
        stateUpdated,
        durableFactsWritten,
      };
      options.onConsolidated?.(consolidated);
      return consolidated;
    } catch (error) {
      if (controller.signal.aborted || generationByBotId.get(botId) !== myGeneration) {
        const preempted: BotConsolidationResult = {
          status: 'preempted',
          botId,
          sessionId,
          trigger,
          reason: 'aborted_on_preempt',
        };
        options.onConsolidated?.(preempted);
        return preempted;
      }
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[BotAutoConsolidator] Consolidation failed:', {
        botId,
        sessionId,
        trigger,
        error: message,
      });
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
      clearIdleTimer(botId);
      const timer = setTimeout(() => {
        idleTimersByBotId.delete(botId);
        void runConsolidation(botId, sessionId, 'idle');
      }, idleDelayMs);
      // Never block Node.js process exit solely on a pending idle timer.
      if (typeof timer.unref === 'function') {
        timer.unref();
      }
      idleTimersByBotId.set(botId, { sessionId, timer });
    },

    triggerImmediate(
      botId: string,
      sessionId: string,
      trigger: 'clear' | 'rotation',
      triggerOptions?: { allowWhileBotLocked?: boolean },
    ): Promise<BotConsolidationResult> {
      return runConsolidation(botId, sessionId, trigger, triggerOptions);
    },

    preempt(botId: string): boolean {
      let preemptedAny = false;
      if (idleTimersByBotId.has(botId)) {
        clearIdleTimer(botId);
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

    cancelSession(sessionId: string): void {
      for (const [botId, entry] of idleTimersByBotId.entries()) {
        if (entry.sessionId === sessionId) {
          clearTimeout(entry.timer);
          idleTimersByBotId.delete(botId);
        }
      }
      for (const [botId, active] of activeRunsByBotId.entries()) {
        if (active.sessionId === sessionId) {
          nextGeneration(botId);
          activeRunsByBotId.delete(botId);
          active.controller.abort();
        }
      }
      cursorBySessionId.delete(sessionId);
    },

    isConsolidating(botId: string): boolean {
      return activeRunsByBotId.has(botId);
    },

    shutdown(): void {
      for (const [, entry] of idleTimersByBotId) {
        clearTimeout(entry.timer);
      }
      idleTimersByBotId.clear();
      for (const [botId, active] of activeRunsByBotId) {
        nextGeneration(botId);
        active.controller.abort();
      }
      activeRunsByBotId.clear();
      cursorBySessionId.clear();
    },
  };
}
