import { appConfigDb, hasConnection, sessionsDb } from '@/modules/database/index.js';
import { isBotContextPollutedTitle, stripBotContextEnvelopeText } from '@/shared/bot-context-envelope.js';
import type { AntigravitySessionTitleTarget } from '@/shared/index.js';
import { AppError, awaitWithAbort, parseFilesInputTag } from '@/shared/index.js';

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
let tail = Promise.resolve();
const history = new AntigravitySessionsProvider();

function report(target: AntigravitySessionTitleTarget, stage: string, error: unknown): void {
  const code = error instanceof AppError ? error.code : 'ANTIGRAVITY_TITLE_FAILED';
  console.warn(`[AntigravityTitle] ${target.appSessionId} ${target.nativeSessionId} ${stage} ${code}`);
}

function isPlaceholderTitle(name: string | null | undefined): boolean {
  return PLACEHOLDER_TITLES.has((name ?? '').trim());
}

function eligible(target: AntigravitySessionTitleTarget, signal: AbortSignal, deadline: number): boolean {
  if (signal.aborted || Date.now() >= deadline || !antigravitySessionTitleService.getSettings().enabled) {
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
  ) {
    return false;
  }
  if (!target.isNewSession && !isPlaceholderTitle(row.custom_name)) {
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
  if (sessionsDb.applyAutomaticSessionName(target.appSessionId, 'antigravity', target.nativeSessionId, name)) {
    await awaitWithAbort(
      import('@/modules/websocket/index.js').then(({ broadcastSessionUpserted }) => (
        broadcastSessionUpserted(target.appSessionId, { metadataOnly: true })
      )),
      signal,
    );
  }
}

async function execute(
  target: AntigravitySessionTitleTarget,
  controller: AbortController,
  deadline: number,
): Promise<void> {
  if (!eligible(target, controller.signal, deadline)) return;
  const prompt = await findPrompt(target, controller.signal);
  if (!prompt || !eligible(target, controller.signal, deadline)) return;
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
 * Consumers: `antigravity-runtime.provider.ts` (enqueues after normal turns),
 * `antigravity-session-synchronizer.provider.ts` (checks enabled state to avoid
 * overwriting local Chinese titles with engine-native English titles),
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
    const timer = setTimeout(() => {
      controller.abort(new AppError('Antigravity title deadline expired.', {
        code: 'ANTIGRAVITY_TITLE_TIMEOUT',
        statusCode: 504,
      }));
    }, timeoutMs);
    timer.unref?.();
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

    const timer = setTimeout(() => {
      controller.abort(new AppError('Antigravity title deadline expired.', {
        code: 'ANTIGRAVITY_TITLE_TIMEOUT',
        statusCode: 504,
      }));
    }, Math.max(1, deadline - Date.now()));
    timer.unref?.();

    const snapshot = { ...target };
    const done = tail
      .then(async () => {
        await execute(snapshot, controller, deadline);
      })
      .catch((error) => report(snapshot, 'execute', error))
      .finally(() => {
        clearTimeout(timer);
        jobs.delete(key);
      });

    jobs.set(key, { done, controller });
    tail = done;
    return done;
  },
};
