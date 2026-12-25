import fs from 'node:fs';
import path from 'node:path';

import Database from 'better-sqlite3';

import { appConfigDb, hasConnection, sessionsDb } from '@/modules/database/index.js';
import { isBotContextPollutedTitle, stripBotContextEnvelopeText } from '@/shared/bot-context-envelope.js';
import type { AntigravitySessionTitleTarget, ProviderModelsDefinition } from '@/shared/types.js';
import { AppError, awaitWithAbort, parseFilesInputTag } from '@/shared/index.js';

import {
  getAntigravityAcpDataRoot,
  getAntigravitySummariesDbPath,
} from '../list/antigravity/antigravity-data-root.js';
import {
  findCatalogOptionForModelString,
  splitModelEffortSuffix,
} from '../list/antigravity/antigravity-model-effort.js';
import { ANTIGRAVITY_BUILTIN_MODELS } from '../list/antigravity/antigravity-models.provider.js';
import {
  ANTIGRAVITY_TITLE_EFFORT,
  ANTIGRAVITY_TITLE_MODEL,
  generateAntigravitySessionTitle,
} from '../list/antigravity/antigravity-session-title.js';
import { AntigravitySessionsProvider } from '../list/antigravity/antigravity-sessions.provider.js';

const CONFIG_KEY = 'antigravity_session_titles_enabled';
const DEFAULT_DEADLINE_MS = 30_000;
const PLACEHOLDER_TITLES = new Set([
  '',
  'New Session',
  'Untitled Session',
  'Untitled Antigravity Session',
  'Antigravity Session',
]);

const jobs = new Map<string, { done: Promise<void>; controller: AbortController }>();
let titleModelAvailable: boolean | null = null;
let tail = Promise.resolve();
const history = new AntigravitySessionsProvider();

function isDisabledError(value: unknown): boolean {
  return value instanceof AppError && value.code === 'ANTIGRAVITY_TITLE_DISABLED';
}

function report(target: AntigravitySessionTitleTarget, stage: string, error: unknown): void {
  const code = error instanceof AppError ? error.code : 'ANTIGRAVITY_TITLE_FAILED';
  console.warn(`[AntigravityTitle] ${target.appSessionId} ${target.nativeSessionId} ${stage} ${code}`);
}

function isPlaceholderTitle(name: string | null | undefined): boolean {
  return PLACEHOLDER_TITLES.has((name ?? '').trim());
}

function readNativeAntigravityTitle(nativeSessionId: string): string | null {
  const id = nativeSessionId.trim();
  if (!id) return null;

  const dbPaths = Array.from(new Set([
    getAntigravitySummariesDbPath(),
    path.join(getAntigravityAcpDataRoot(), 'conversation_summaries.db'),
  ]));

  for (const dbPath of dbPaths) {
    if (!fs.existsSync(dbPath)) continue;
    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      const row = db
        .prepare('SELECT title FROM conversation_summaries WHERE conversation_id = ? LIMIT 1')
        .get(id) as { title?: unknown } | undefined;
      const rawTitle = typeof row?.title === 'string' ? row.title.trim() : '';
      if (!rawTitle) continue;
      const stripped = stripBotContextEnvelopeText(rawTitle).trim();
      if (!stripped || isBotContextPollutedTitle(stripped) || isPlaceholderTitle(stripped)) {
        continue;
      }
      return stripped;
    } catch {
      console.warn('[AntigravityTitle] Native title query failed.');
      // Best-effort fallback only; the periodic synchronizer still catches later writes.
    } finally {
      db?.close();
    }
  }

  return null;
}

async function fallbackToNativeTitle(target: AntigravitySessionTitleTarget): Promise<void> {
  const nativeTitle = readNativeAntigravityTitle(target.nativeSessionId);
  if (!nativeTitle) return;
  const changed = sessionsDb.applyAutomaticSessionName(
    target.appSessionId,
    'antigravity',
    target.nativeSessionId,
    nativeTitle,
  );
  if (changed) {
    const { broadcastSessionUpserted } = await import('@/modules/websocket/index.js');
    broadcastSessionUpserted(target.appSessionId, { metadataOnly: true });
  }
}

function hasAntigravityTitleModel(models: ProviderModelsDefinition): boolean {
  const matched = findCatalogOptionForModelString(ANTIGRAVITY_TITLE_MODEL, models.OPTIONS);
  if (!matched) {
    return false;
  }
  if (matched.option.value === ANTIGRAVITY_TITLE_MODEL) {
    return true;
  }
  const { base, effort } = splitModelEffortSuffix(ANTIGRAVITY_TITLE_MODEL);
  if (matched.option.value !== base) {
    return false;
  }
  const requiredTier = effort ?? ANTIGRAVITY_TITLE_EFFORT;
  return matched.option.effort?.values.some((entry) => entry.value === requiredTier) === true;
}

function titleTimeoutError(): AppError {
  return new AppError('Antigravity title deadline expired.', {
    code: 'ANTIGRAVITY_TITLE_TIMEOUT',
    statusCode: 504,
  });
}

function scheduleTitleTimeout(controller: AbortController, delay: number) {
  const timer = setTimeout(() => controller.abort(titleTimeoutError()), delay);
  timer.unref?.();
  return timer;
}

function eligible(target: AntigravitySessionTitleTarget, signal: AbortSignal, deadline: number): boolean {
  if (target.models) {
    antigravitySessionTitleService.syncModelAvailability(target.models);
  }
  signal.throwIfAborted();
  if (Date.now() >= deadline) throw titleTimeoutError();
  if (
    !antigravitySessionTitleService.getSettings().enabled
    || titleModelAvailable === false
  ) {
    return false;
  }
  const row = sessionsDb.getSessionById(target.appSessionId);
  if (
    !row
    || row.provider !== 'antigravity'
    || row.provider_session_id !== target.nativeSessionId
    || row.isArchived
    || row.name_locked
    || row.forked_from_session_id
    || row.bot_id
    || row.auto_title_status !== null
  ) {
    return false;
  }
  return true;
}

function extractUserText(value: string): string | null {
  const withoutFiles = parseFilesInputTag(value).text;
  const text = stripBotContextEnvelopeText(withoutFiles).trim();
  if (
    !text
    || isBotContextPollutedTitle(text)
    || /^(?:# (?:AGENTS\.md|.*instructions for)|<environment_context>|<INSTRUCTIONS>|<user_instructions>|<system|<tool_|<task_notification>|<turn_aborted>)/iu.test(text)
  ) {
    return null;
  }
  return text;
}

async function findPrompt(target: AntigravitySessionTitleTarget, signal: AbortSignal): Promise<string | null> {
  if (target.initialPrompt !== undefined) {
    return extractUserText(target.initialPrompt);
  }
  const first = await awaitWithAbort(history.fetchHistory(target.appSessionId, { limit: 1 }), signal);
  let consumed = 0;
  while (consumed < first.total) {
    const limit = Math.min(50, first.total - consumed);
    const page = await awaitWithAbort(
      history.fetchHistory(target.appSessionId, { limit, offset: Math.max(0, first.total - consumed - limit) }),
      signal,
    );
    for (const message of page.messages) {
      if (message.role === 'user' && message.kind === 'text' && typeof message.content === 'string') {
        const prompt = extractUserText(message.content);
        if (prompt) return prompt;
      }
    }
    consumed += limit;
  }
  return null;
}

async function apply(
  target: AntigravitySessionTitleTarget,
  name: string,
  signal: AbortSignal,
  deadline: number,
): Promise<void> {
  if (!eligible(target, signal, deadline)) return;
  const changed = sessionsDb.applyAutomaticSessionName(
    target.appSessionId,
    'antigravity',
    target.nativeSessionId,
    name,
  );
  sessionsDb.markAutoTitleStatus(
    target.appSessionId,
    'antigravity',
    target.nativeSessionId,
    'generated',
  );
  if (changed) {
    try {
      const { broadcastSessionUpserted } = await import('@/modules/websocket/index.js');
      broadcastSessionUpserted(target.appSessionId, { metadataOnly: true });
    } catch (error) {
      report(target, 'broadcast', error);
    }
  }
}

async function execute(
  target: AntigravitySessionTitleTarget,
  controller: AbortController,
  deadline: number,
): Promise<void> {
  if (!eligible(target, controller.signal, deadline)) return;
  const prompt = await findPrompt(target, controller.signal);
  if (!eligible(target, controller.signal, deadline) || !prompt) return;
  const remainingMs = Math.max(1, deadline - Date.now());
  const title = await antigravitySessionTitleService.generateTitle({
    prompt,
    projectPath: target.workingDirectory,
    model: ANTIGRAVITY_TITLE_MODEL,
    effort: ANTIGRAVITY_TITLE_EFFORT,
    timeoutMs: remainingMs,
    signal: controller.signal,
  });
  await apply(target, title, controller.signal, deadline);
}

/**
 * Antigravity session title generator and background scheduler.
 *
 * Consumers: `antigravity-runtime.provider.ts` (syncs model availability and
 * enqueues after normal turns), `antigravity-session-synchronizer.provider.ts`
 * (checks whether to suppress engine-native English titles),
 * `provider.routes.ts` (settings endpoints), and unit tests.
 */
export const antigravitySessionTitleService = {
  getSettings(): { enabled: boolean } {
    if (!hasConnection()) return { enabled: true };
    const raw = appConfigDb.get(CONFIG_KEY);
    if (raw == null) return { enabled: true };
    if (raw !== 'true' && raw !== 'false') {
      throw new AppError('Invalid Antigravity title setting.', { code: 'ANTIGRAVITY_TITLE_CONFIG', statusCode: 500 });
    }
    return { enabled: raw === 'true' };
  },

  updateSettings(enabled: boolean): { enabled: boolean } {
    appConfigDb.set(CONFIG_KEY, String(enabled));
    if (!enabled) {
      for (const job of jobs.values()) {
        job.controller.abort(new AppError('Antigravity title generation disabled.', {
          code: 'ANTIGRAVITY_TITLE_DISABLED',
          statusCode: 409,
        }));
      }
    }
    return { enabled };
  },

  /**
   * Records whether the account's live `agy models` catalog offers `gemini-helium-low`.
   * Ignores the static builtin fallback so a transient CLI probe failure does not
   * falsely mark the title model unavailable.
   */
  syncModelAvailability(models: ProviderModelsDefinition | null | undefined): boolean | null {
    if (!models || models === ANTIGRAVITY_BUILTIN_MODELS || models.OPTIONS.length === 0) {
      return titleModelAvailable;
    }
    titleModelAvailable = hasAntigravityTitleModel(models);
    return titleModelAvailable;
  },

  /**
   * Returns true only when the local Chinese title generator is active, the
   * title model is not known to be unavailable, and this session already has a
   * settled local/legacy title (`'generated'` or `'legacy'`). Before local
   * generation finishes (`NULL`), or when disabled / unavailable / `'failed'`,
   * the synchronizer lets Antigravity's native title display immediately; once
   * the Chinese title lands, `applyAutomaticSessionName` overwrites it and
   * marks `'generated'` so subsequent sync passes keep the Chinese title.
   */
  shouldSuppressEngineTitle(nativeSessionId?: string | null): boolean {
    if (!this.getSettings().enabled) {
      return false;
    }
    if (titleModelAvailable === false) {
      return false;
    }
    const normalizedId = nativeSessionId?.trim();
    if (!normalizedId || !hasConnection()) {
      return false;
    }
    const status = sessionsDb.getAutoTitleStatusByProviderSessionId('antigravity', normalizedId);
    return status === 'generated' || status === 'legacy';
  },

  async generateTitle(input: {
    prompt: string;
    projectPath: string;
    model?: string;
    effort?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<string> {
    if (input.signal) {
      return generateAntigravitySessionTitle({
        prompt: input.prompt,
        projectPath: input.projectPath,
        model: input.model,
        effort: input.effort,
        timeoutMs: input.timeoutMs,
        signal: input.signal,
      });
    }
    const timeoutMs = input.timeoutMs && input.timeoutMs > 0 ? Math.round(input.timeoutMs) : DEFAULT_DEADLINE_MS;
    const controller = new AbortController();
    const timer = scheduleTitleTimeout(controller, timeoutMs);
    try {
      return await generateAntigravitySessionTitle({
        prompt: input.prompt,
        projectPath: input.projectPath,
        model: input.model,
        effort: input.effort,
        timeoutMs,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  },

  enqueue(target: AntigravitySessionTitleTarget): Promise<void> {
    const key = JSON.stringify([target.appSessionId, target.nativeSessionId]);
    const pending = jobs.get(key);
    if (pending) return pending.done;

    const controller = new AbortController();
    const deadline = Date.now() + DEFAULT_DEADLINE_MS;
    try {
      if (!eligible(target, controller.signal, deadline)) return Promise.resolve();
    } catch (error) {
      report(target, 'eligibility', error);
      return Promise.resolve();
    }

    const timer = scheduleTitleTimeout(controller, Math.max(1, deadline - Date.now()));

    const snapshot = { ...target };
    const done = tail
      .then(async () => {
        await execute(snapshot, controller, deadline);
      })
      .catch(async (error) => {
        report(snapshot, 'execute', error);
        if (isDisabledError(error) || isDisabledError(controller.signal.reason)) {
          return;
        }
        if (hasConnection()) {
          const markedFailed = sessionsDb.markAutoTitleStatus(
            snapshot.appSessionId,
            'antigravity',
            snapshot.nativeSessionId,
            'failed',
          );
          if (!markedFailed) {
            return;
          }
          try {
            await fallbackToNativeTitle(snapshot);
          } catch (fallbackError) {
            report(snapshot, 'native_fallback', fallbackError);
          }
        }
      })
      .finally(() => {
        clearTimeout(timer);
        jobs.delete(key);
      });

    jobs.set(key, { done, controller });
    tail = done;
    return done;
  },
};
