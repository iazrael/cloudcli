/**
 * Dedicated title generator for CloudCLI Bot sessions.
 *
 * Reuses the global Bot memory consolidation engine/model setting
 * (`bot_consolidation_settings`, falling back to the Bot's own foreground
 * provider/model when `mode === 'bot_default'`) while forcing reasoning effort
 * to `low`, and invokes `runEphemeralAgentPrompt` on the user's stripped first
 * turn prompt. Any failure, timeout, or polluted output fails open so the
 * synchronously seeded first-sentence fallback title stays intact.
 *
 * Consumers: `bots-runtime.service.ts` and Bot unit tests.
 */

import { sessionsDb } from '@/modules/database/index.js';
import { runEphemeralAgentPrompt } from '@/modules/providers/index.js';
import type {
  EphemeralAgentPromptRequest,
  EphemeralAgentPromptResult,
} from '@/modules/providers/index.js';
import { broadcastSessionUpserted } from '@/modules/websocket/index.js';
import { isBotContextPollutedTitle, stripBotContextEnvelopeText } from '@/shared/bot-context-envelope.js';
import type {
  BotActivityUsage,
  BotConsolidationSettingsView,
  BotCoordinatorProvider,
  BotRecord,
  BotTitleGenerator,
} from '@/shared/types.js';

import { appendBotActivity } from './bot-activity.store.js';
import { getBotConsolidationSettingsView } from './bot-consolidation-settings.service.js';

const DEFAULT_TITLE_TIMEOUT_MS = 15_000;
const MAX_PROMPT_INPUT_CHARS = 600;
const MAX_GENERATED_TITLE_CHARS = 40;
const FORCED_TITLE_EFFORT = 'low';

const PLACEHOLDER_TITLES = new Set([
  '',
  'New Session',
  'Untitled Session',
  'Claude Session',
  'Codex Session',
  'Cursor Session',
  'OpenCode Session',
  'ZCode Session',
  'Antigravity Session',
]);

/**
 * JSON Schema passed to engines supporting native structured output when
 * generating a concise Bot session title.
 */
const BOT_TITLE_OUTPUT_SCHEMA: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  required: ['title'],
  properties: {
    title: {
      type: 'string',
      maxLength: MAX_GENERATED_TITLE_CHARS,
    },
  },
};

type BotTitlePromptRunner = (
  request: EphemeralAgentPromptRequest,
) => Promise<EphemeralAgentPromptResult>;

type BotTitleTargetEngine = {
  provider: BotCoordinatorProvider;
  model: string | null;
  effort: 'low';
};

/**
 * Resolves which provider/model generates a Bot session title:
 * - follows `bot_consolidation_settings` when `mode === 'custom'`;
 * - otherwise falls back to the Bot's own `defaultProvider` / `defaultModel`;
 * - always forces reasoning effort to `'low'` for low latency and token cost.
 *
 * Consumed by `generateBotSessionTitle` and unit tests.
 */
export function resolveBotTitleTargetEngine(
  bot: Pick<BotRecord, 'defaultProvider' | 'defaultModel'>,
  consolidationSettings: BotConsolidationSettingsView = getBotConsolidationSettingsView(),
): BotTitleTargetEngine {
  if (consolidationSettings.mode === 'custom' && consolidationSettings.provider) {
    return {
      provider: consolidationSettings.provider,
      model: consolidationSettings.model?.trim() || null,
      effort: FORCED_TITLE_EFFORT,
    };
  }
  return {
    provider: bot.defaultProvider,
    model: bot.defaultModel?.trim() || null,
    effort: FORCED_TITLE_EFFORT,
  };
}

const TITLE_SYSTEM_PROMPT = [
  'You generate concise conversation titles summarizing the user message.',
  'Rules:',
  '- Match the user message language (Chinese or English).',
  '- Keep it short (ideally 6–18 Chinese characters or 3–7 English words, max 40 chars).',
  '- No surrounding quotes, prefixes, emojis, or trailing punctuation.',
  '- Return strictly a JSON object matching {"title": "..."} with no extra commentary.',
].join('\n');

function buildTitleUserPrompt(cleanUserPrompt: string): string {
  return cleanUserPrompt.slice(0, MAX_PROMPT_INPUT_CHARS);
}

function extractRawTitleCandidate(rawOutput: string): string {
  const trimmed = rawOutput.trim();
  if (!trimmed) {
    return '';
  }

  // Strip optional ```json ... ``` fence before attempting JSON extraction.
  const unfenced = trimmed
    .replace(/^```(?:json)?\s*\r?\n?/i, '')
    .replace(/\r?\n?```\s*$/, '')
    .trim();

  const jsonStart = unfenced.indexOf('{');
  const jsonEnd = unfenced.lastIndexOf('}');
  if (jsonStart >= 0 && jsonEnd > jsonStart) {
    try {
      const parsed = JSON.parse(unfenced.slice(jsonStart, jsonEnd + 1)) as { title?: unknown };
      return typeof parsed.title === 'string' ? parsed.title.trim() : '';
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
      console.warn('[BotTitleGenerator] Invalid JSON title response, keeping fallback.');
      return '';
    }
  }
  if (unfenced.startsWith('{')) return '';

  const firstLine = unfenced
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean) ?? '';
  return firstLine.replace(/^(?:title|标题)\s*[:：]\s*/i, '');
}

function sanitizeGeneratedTitle(rawCandidate: string): string | null {
  const stripped = stripBotContextEnvelopeText(rawCandidate)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[。？！；?!;]+$/g, '')
    .replace(/^["'“”‘’`《》【】\[\]\s]+|["'“”‘’`《》【】\[\]\s]+$/g, '')
    .replace(/[。？！；?!;]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, MAX_GENERATED_TITLE_CHARS)
    .trim();

  if (!stripped || PLACEHOLDER_TITLES.has(stripped) || isBotContextPollutedTitle(stripped)) {
    return null;
  }
  return stripped;
}

/**
 * Generates a concise title for a Bot session using the consolidation model
 * with reasoning effort forced to `low`. Returns `null` on failure, timeout,
 * abort, or invalid/polluted output so callers keep their fallback title.
 *
 * Consumed by `createBotTitleGenerator` and unit tests.
 */
async function generateBotSessionTitleDetailed(
  input: {
    bot: Pick<BotRecord, 'botId' | 'projectPath' | 'defaultProvider' | 'defaultModel'>;
    userPrompt: string;
    sourceSessionId?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
  deps: {
    runPrompt?: BotTitlePromptRunner;
    getConsolidationSettings?: () => BotConsolidationSettingsView;
  } = {},
): Promise<{
  title: string | null;
  attempted: boolean;
  failed: boolean;
  error: string | null;
  provider: BotCoordinatorProvider | null;
  model: string | null;
  durationMs: number;
  usage: BotActivityUsage | null;
}> {
  const cleanPrompt = stripBotContextEnvelopeText(input.userPrompt).trim();
  if (!cleanPrompt || input.signal?.aborted) {
    return {
      title: null,
      attempted: false,
      failed: false,
      error: null,
      provider: null,
      model: null,
      durationMs: 0,
      usage: null,
    };
  }

  const settings = (deps.getConsolidationSettings ?? getBotConsolidationSettingsView)();
  const target = resolveBotTitleTargetEngine(input.bot, settings);
  const runPrompt: BotTitlePromptRunner = deps.runPrompt ?? ((req) => runEphemeralAgentPrompt(req));
  const timeoutMs = input.timeoutMs && input.timeoutMs > 0
    ? Math.round(input.timeoutMs)
    : DEFAULT_TITLE_TIMEOUT_MS;
  const signal = input.signal ?? new AbortController().signal;
  const startedAtMs = Date.now();

  try {
    const result = await runPrompt({
      provider: target.provider,
      projectPath: input.bot.projectPath,
      ...(input.sourceSessionId ? { sourceSessionId: input.sourceSessionId } : {}),
      systemPrompt: TITLE_SYSTEM_PROMPT,
      userPrompt: buildTitleUserPrompt(cleanPrompt),
      ...(target.model ? { model: target.model } : {}),
      effort: target.effort,
      timeoutMs,
      signal,
      outputSchema: BOT_TITLE_OUTPUT_SCHEMA,
    });
    const durationMs = result.durationMs ?? Math.max(0, Date.now() - startedAtMs);
    if (signal.aborted) {
      return {
        title: null,
        attempted: false,
        failed: false,
        error: null,
        provider: result.provider,
        model: target.model,
        durationMs,
        usage: result.usage ?? null,
      };
    }
    const candidate = extractRawTitleCandidate(result.text ?? '');
    const title = sanitizeGeneratedTitle(candidate);
    return {
      title,
      attempted: true,
      failed: false,
      error: null,
      provider: result.provider,
      model: target.model,
      durationMs,
      usage: result.usage ?? null,
    };
  } catch (error) {
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    const errMessage = error instanceof Error ? error.message : String(error);
    if (!signal.aborted) {
      console.warn('[BotTitleGenerator] Ephemeral title generation failed; keeping fallback title:', {
        provider: target.provider,
        error: errMessage,
      });
    }
    return {
      title: null,
      attempted: !signal.aborted,
      failed: !signal.aborted,
      error: signal.aborted ? null : errMessage,
      provider: target.provider,
      model: target.model,
      durationMs,
      usage: null,
    };
  }
}

export async function generateBotSessionTitle(
  input: {
    bot: Pick<BotRecord, 'projectPath' | 'defaultProvider' | 'defaultModel'>;
    userPrompt: string;
    sourceSessionId?: string;
    signal?: AbortSignal;
    timeoutMs?: number;
  },
  deps: {
    runPrompt?: BotTitlePromptRunner;
    getConsolidationSettings?: () => BotConsolidationSettingsView;
  } = {},
): Promise<string | null> {
  const outcome = await generateBotSessionTitleDetailed(
    {
      ...input,
      bot: {
        ...input.bot,
        botId: '',
      },
    },
    deps,
  );
  return outcome.title;
}

/**
 * Creates a lifecycle-managed async title generator for `BotsRuntime`.
 * Deduplicates per session, checks session validity / user rename lock before
 * persisting, and aborts in-flight jobs on session invalidation or shutdown.
 *
 * Consumed by `bots-runtime.service.ts` and unit tests.
 */
export function createBotTitleGenerator(options: {
  runPrompt?: BotTitlePromptRunner;
  getConsolidationSettings?: () => BotConsolidationSettingsView;
  timeoutMs?: number;
  onTitleApplied?: (sessionId: string, title: string) => void;
} = {}): BotTitleGenerator {
  const inFlightControllers = new Map<string, AbortController>();
  const attemptedSessions = new Set<string>();

  const cancel = (sessionId: string): void => {
    const controller = inFlightControllers.get(sessionId);
    if (controller) {
      inFlightControllers.delete(sessionId);
      controller.abort();
    }
    attemptedSessions.delete(sessionId);
  };

  return {
    scheduleTitleGeneration({ sessionId, bot, userPrompt }): void {
      if (attemptedSessions.has(sessionId) || inFlightControllers.has(sessionId)) {
        return;
      }
      attemptedSessions.add(sessionId);
      const controller = new AbortController();
      inFlightControllers.set(sessionId, controller);

      void (async () => {
        try {
          const outcome = await generateBotSessionTitleDetailed(
            {
              bot,
              userPrompt,
              sourceSessionId: sessionId,
              signal: controller.signal,
              timeoutMs: options.timeoutMs,
            },
            {
              runPrompt: options.runPrompt,
              getConsolidationSettings: options.getConsolidationSettings,
            },
          );
          if (outcome.attempted && !controller.signal.aborted) {
            appendBotActivity(bot.projectPath, {
              botId: bot.botId,
              type: 'title_generation',
              status: outcome.failed ? 'failed' : (outcome.title ? 'completed' : 'skipped'),
              trigger: 'auto',
              atMs: Date.now(),
              durationMs: outcome.durationMs,
              provider: outcome.provider,
              model: outcome.model,
              summary: outcome.failed
                ? '自动生成会话标题失败，保留首句标题'
                : (outcome.title ? `生成会话标题：${outcome.title}` : '自动生成标题无有效结果，保留首句标题'),
              sessionId,
              error: outcome.error,
              usage: outcome.usage,
            });
          }
          const generatedTitle = outcome.title;
          if (!generatedTitle || controller.signal.aborted) {
            return;
          }

          const currentSession = sessionsDb.getSessionById(sessionId);
          if (
            !currentSession
            || currentSession.isArchived !== 0
            || currentSession.bot_id !== bot.botId
            || currentSession.name_locked !== 0
          ) {
            return;
          }

          const result = sessionsDb.applySessionTitle({
            sessionId,
            name: generatedTitle,
            source: 'ai',
            caller: 'bot-title',
            requireActive: true,
            expectedBotId: bot.botId,
          });
          if (result.textChanged) {
            options.onTitleApplied?.(sessionId, generatedTitle);
            void broadcastSessionUpserted(sessionId, { metadataOnly: true }).catch((error: unknown) => {
              console.warn('[BotTitleGenerator] Failed to broadcast generated Bot session title:', error);
            });
          }
        } finally {
          if (inFlightControllers.get(sessionId) === controller) {
            inFlightControllers.delete(sessionId);
          }
        }
      })();
    },

    cancel,

    shutdown(): void {
      for (const controller of inFlightControllers.values()) {
        controller.abort();
      }
      inFlightControllers.clear();
      attemptedSessions.clear();
    },
  };
}
