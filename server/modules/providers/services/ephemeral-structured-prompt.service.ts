/**
 * Ephemeral, tool-less single-turn structured prompt runner across Coordinator engines
 * (`codex`, `claude`, `zcode`, `antigravity`, `opencode`).
 *
 * Used by background maintenance pipelines (such as `BotAutoConsolidator`) so they run
 * through the Bot's own local Agent CLI without requiring extra cloud API keys, without
 * polluting the sidebar session list, and with immediate `AbortSignal` preemption.
 *
 * Engine isolation strategies:
 * - `codex`: borrows an ephemeral read-only auxiliary thread (`dynamicTools: []`,
 *   `sandbox: 'read-only'`, `approvalPolicy: 'never'`) on the session's resident app-server
 *   when open, or launches a transient isolated Codex worker that is disposed on return.
 * - `claude`: calls `@anthropic-ai/claude-agent-sdk` `query` with `persistSession: false`,
 *   `tools: []`, `allowedTools: []`, `permissionMode: 'dontAsk'`, `settingSources: []`,
 *   `strictMcpConfig: true`, `maxTurns: 1`.
 * - `zcode` / `antigravity`: invokes `providerRuntimeService.run` on a synthetic unpersisted
 *   session id (`forceNewSession: true`, `residentBetweenTurns: false`, `suppressNotifications: true`,
 *   `permissionMode: 'default'`, `unattended: true`, `disableMcp: true`, plus `toolAllowlist: []` for
 *   ZCode), aborting via `providerRuntimeService.abort` on preemption, and purging the ephemeral
 *   native session storage in `finally`.
 * - `opencode`: asks the running service for one unstored answer on an empty session that denies every
 *   tool, and deletes that session afterwards (see `opencode-ephemeral-prompt.ts`).
 *
 * Consumers: `server/modules/providers/index.ts`, `server/modules/bots/bot-agent-extractor.service.ts`,
 * and unit tests.
 */

import { randomUUID } from 'node:crypto';

import { query as claudeSdkQuery } from '@anthropic-ai/claude-agent-sdk';

import { broadcastSessionRemoved } from '@/modules/websocket/index.js';
import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import type {
  AnyRecord,
  BotActivityUsage,
  BotCoordinatorProvider,
  ProviderModelsDefinition,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';
import {
  AppError,
  awaitWithAbort,
  buildCodexTitleIsolationConfig,
  readObjectRecord,
} from '@/shared/utils.js';

import { AntigravitySessionsProvider } from '../list/antigravity/antigravity-sessions.provider.js';
import {
  borrowCodexAuxiliaryThread,
  createCodexTitleWorker,
  listCodexResidentSessions,
  readCodexResidentMetadata,
  releaseCodexResidentSession,
  type CodexAuxiliaryThread,
} from '../list/codex/codex-session-manager.js';
import { runOpenCodeEphemeralPrompt } from '../list/opencode/opencode-ephemeral-prompt.js';
import { ZCodeSessionsProvider } from '../list/zcode/zcode-sessions.provider.js';
import {
  markEphemeralNativeSession,
  removeShadowedEphemeralSession,
  unmarkEphemeralNativeSession,
} from '../shared/sessions/ephemeral-native-sessions.js';

import { providerModelsService } from './provider-models.service.js';
import { providerRuntimeService } from './provider-runtime.service.js';

const DEFAULT_EPHEMERAL_TIMEOUT_MS = 45_000;
const MAX_CODEX_OUTPUT_BYTES = 32 * 1024;
const CLEANUP_RPC_TIMEOUT_MS = 1_500;

const EMPTY_MODEL_CATALOG: ProviderModelsDefinition = {
  OPTIONS: [],
  DEFAULT: '',
};

export type EphemeralAgentPromptMode =
  | 'codex-auxiliary-resident'
  | 'codex-auxiliary-worker'
  | 'claude-ephemeral'
  | 'zcode-oneshot'
  | 'antigravity-oneshot'
  | 'opencode-generate';

export type EphemeralAgentPromptRequest = {
  provider: BotCoordinatorProvider;
  projectPath: string;
  /** Optional app session id of the conversation being processed (used by Codex to reuse an open resident process). */
  sourceSessionId?: string;
  model?: string | null;
  effort?: string | null;
  systemPrompt: string;
  userPrompt: string;
  /** Optional JSON Schema enforced natively by engines that support it (Codex `outputSchema`). */
  outputSchema?: Record<string, unknown>;
  timeoutMs?: number;
  signal: AbortSignal;
};

export type EphemeralAgentPromptResult = {
  text: string;
  provider: BotCoordinatorProvider;
  mode: EphemeralAgentPromptMode;
  durationMs?: number;
  usage?: BotActivityUsage | null;
};

function readNonNegativeFiniteNumber(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
}

function normalizeEphemeralUsage(raw: {
  inputTokens?: unknown;
  outputTokens?: unknown;
  cacheReadTokens?: unknown;
  totalTokens?: unknown;
  costUsd?: unknown;
}): BotActivityUsage | null {
  const inputTokens = readNonNegativeFiniteNumber(raw.inputTokens);
  const outputTokens = readNonNegativeFiniteNumber(raw.outputTokens);
  const cacheReadTokens = readNonNegativeFiniteNumber(raw.cacheReadTokens);
  const explicitTotal = readNonNegativeFiniteNumber(raw.totalTokens);
  const costUsd = readNonNegativeFiniteNumber(raw.costUsd);
  const computedTotal = explicitTotal !== null
    ? explicitTotal
    : (inputTokens !== null || outputTokens !== null || cacheReadTokens !== null
      ? (inputTokens ?? 0) + (outputTokens ?? 0) + (cacheReadTokens ?? 0)
      : null);
  if (
    inputTokens === null
    && outputTokens === null
    && cacheReadTokens === null
    && computedTotal === null
    && costUsd === null
  ) {
    return null;
  }
  return {
    ...(inputTokens !== null ? { inputTokens } : {}),
    ...(outputTokens !== null ? { outputTokens } : {}),
    ...(cacheReadTokens !== null ? { cacheReadTokens } : {}),
    ...(computedTotal !== null ? { totalTokens: computedTotal } : {}),
    ...(costUsd !== null ? { costUsd } : {}),
  };
}

export type EphemeralAgentPromptDependencies = {
  listCodexResidentSessions: typeof listCodexResidentSessions;
  createCodexTitleWorker: typeof createCodexTitleWorker;
  releaseCodexResidentSession: typeof releaseCodexResidentSession;
  readCodexResidentMetadata: typeof readCodexResidentMetadata;
  borrowCodexAuxiliaryThread: typeof borrowCodexAuxiliaryThread;
  createClaudeQuery: NonNullable<ProviderRuntimeContext['createQuery']>;
  runProviderRuntime: (
    provider: BotCoordinatorProvider,
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ) => Promise<unknown>;
  abortProviderRuntime: (provider: BotCoordinatorProvider, sessionId: string) => Promise<boolean>;
  runOpenCodePrompt: (input: Parameters<typeof runOpenCodeEphemeralPrompt>[0]) => Promise<string>;
  purgeZCodeNativeSession: (nativeSessionId: string) => Promise<void>;
  purgeAntigravityNativeSession: (nativeSessionId: string) => Promise<void>;
  removeShadowedEphemeralSession: (provider: 'zcode' | 'antigravity' | 'opencode', nativeSessionId: string) => void;
};

const defaultDependencies: EphemeralAgentPromptDependencies = {
  listCodexResidentSessions,
  createCodexTitleWorker,
  releaseCodexResidentSession,
  readCodexResidentMetadata,
  borrowCodexAuxiliaryThread,
  createClaudeQuery: claudeSdkQuery as unknown as NonNullable<ProviderRuntimeContext['createQuery']>,
  runProviderRuntime: (provider, command, options, writer) => (
    providerRuntimeService.run(provider, command, options, writer)
  ),
  abortProviderRuntime: (provider, sessionId) => providerRuntimeService.abort(provider, sessionId),
  runOpenCodePrompt: (input) => runOpenCodeEphemeralPrompt(input, {
    getModels: () => providerModelsService.getProviderModels('opencode'),
  }),
  purgeZCodeNativeSession: async (nativeSessionId: string) => {
    const sessions = new ZCodeSessionsProvider();
    await sessions.cleanupEphemeralSession(nativeSessionId);
  },
  purgeAntigravityNativeSession: async (nativeSessionId: string) => {
    const sessions = new AntigravitySessionsProvider();
    await sessions.cleanupSession(nativeSessionId);
  },
  removeShadowedEphemeralSession: (provider, nativeSessionId) => {
    if (removeShadowedEphemeralSession(provider, nativeSessionId)) {
      broadcastSessionRemoved([nativeSessionId]);
    }
  },
};

function promptError(code: string, message: string, statusCode = 502): AppError {
  return new AppError(message, { code, statusCode });
}

function createDeadlineController(
  externalSignal: AbortSignal,
  timeoutMs: number,
): {
  controller: AbortController;
  deadline: number;
  remaining: () => number;
  dispose: () => void;
} {
  const deadline = Date.now() + Math.max(1_000, timeoutMs);
  const controller = new AbortController();

  const onExternalAbort = () => {
    controller.abort(promptError('EPHEMERAL_PROMPT_ABORTED', 'Ephemeral agent prompt was aborted.', 499));
  };
  if (externalSignal.aborted) {
    onExternalAbort();
  } else {
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    controller.abort(promptError('EPHEMERAL_PROMPT_TIMEOUT', 'Ephemeral agent prompt timed out.', 504));
  }, Math.max(1, deadline - Date.now()));
  timer.unref?.();

  const remaining = (): number => {
    if (externalSignal.aborted) {
      throw promptError('EPHEMERAL_PROMPT_ABORTED', 'Ephemeral agent prompt was aborted.', 499);
    }
    const ms = deadline - Date.now();
    if (ms <= 0 || controller.signal.aborted) {
      throw promptError('EPHEMERAL_PROMPT_TIMEOUT', 'Ephemeral agent prompt timed out.', 504);
    }
    return ms;
  };

  return {
    controller,
    deadline,
    remaining,
    dispose: () => {
      clearTimeout(timer);
      externalSignal.removeEventListener('abort', onExternalAbort);
    },
  };
}

async function runCodexEphemeralPrompt(
  request: EphemeralAgentPromptRequest,
  deps: EphemeralAgentPromptDependencies,
): Promise<EphemeralAgentPromptResult> {
  const { controller, deadline, remaining, dispose } = createDeadlineController(
    request.signal,
    request.timeoutMs ?? DEFAULT_EPHEMERAL_TIMEOUT_MS,
  );
  const bounded = <T>(promise: Promise<T>): Promise<T> => awaitWithAbort(promise, controller.signal);

  const startedAtMs = Date.now();
  let capturedUsage: BotActivityUsage | null = null;
  const existingResident = request.sourceSessionId
    ? deps.listCodexResidentSessions().find((entry) => entry.appSessionId === request.sourceSessionId)
    : undefined;

  let ownedWorker: { key: string; generation: number } | undefined;
  let pendingWorker: Promise<{ key: string; generation: number }> | undefined;
  let borrowed: CodexAuxiliaryThread | undefined;
  let pendingBorrow: Promise<CodexAuxiliaryThread> | undefined;
  let turnId: string | undefined;
  let announcedTurnId: string | undefined;
  let terminal = false;

  const items = new Map<string, string>();
  const terminals = new Map<string, string>();
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const completed = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  void completed.catch(() => {});

  const checkTerminal = () => {
    if (!turnId || !terminals.has(turnId)) {
      return;
    }
    terminal = true;
    if (terminals.get(turnId) === 'completed') {
      finish();
    } else {
      fail(promptError('CODEX_EPHEMERAL_TURN_FAILED', 'Codex auxiliary turn did not complete successfully.'));
    }
  };

  const cleanupBorrow = async (handle: CodexAuxiliaryThread) => {
    const waits: Promise<unknown>[] = [];
    const activeTurnId = turnId ?? announcedTurnId;
    if (activeTurnId && !terminal && !terminals.has(activeTurnId)) {
      waits.push(
        handle
          .call('turn/interrupt', { threadId: handle.threadId, turnId: activeTurnId }, { timeoutMs: CLEANUP_RPC_TIMEOUT_MS })
          .catch((error: unknown) => {
            console.warn('[EphemeralPrompt] Failed to interrupt Codex auxiliary turn:', {
              threadId: handle.threadId,
              turnId: activeTurnId,
              error: error instanceof Error ? error.message : String(error),
            });
          }),
      );
    }
    waits.push(
      handle
        .call('thread/unsubscribe', { threadId: handle.threadId }, { timeoutMs: CLEANUP_RPC_TIMEOUT_MS })
        .catch((error: unknown) => {
          console.warn('[EphemeralPrompt] Failed to unsubscribe Codex auxiliary thread:', {
            threadId: handle.threadId,
            error: error instanceof Error ? error.message : String(error),
          });
        }),
    );
    handle.release();
    await Promise.all(waits);
  };

  try {
    remaining();
    let residentKey: string;
    let generation: number;
    let mode: EphemeralAgentPromptMode;

    if (existingResident) {
      residentKey = existingResident.appSessionId;
      generation = existingResident.generation;
      mode = 'codex-auxiliary-resident';
    } else {
      mode = 'codex-auxiliary-worker';
      pendingWorker = deps.createCodexTitleWorker(
        {
          appSessionId: request.sourceSessionId || `bot-consolidate-${randomUUID()}`,
          nativeThreadId: '',
          generation: 0,
          workingDirectory: request.projectPath,
          model: request.model?.trim() || '',
          models: EMPTY_MODEL_CATALOG,
        },
        deadline,
        controller.signal,
      );
      ownedWorker = await bounded(pendingWorker);
      residentKey = ownedWorker.key;
      generation = ownedWorker.generation;
    }

    const effective = readObjectRecord(
      await bounded(
        deps.readCodexResidentMetadata({
          appSessionId: residentKey,
          generation,
          method: 'config/read',
          workingDirectory: request.projectPath,
          timeoutMs: remaining(),
        }),
      ),
    );
    const isolatedConfig = buildCodexTitleIsolationConfig(effective?.config);

    pendingBorrow = deps.borrowCodexAuxiliaryThread({
      appSessionId: residentKey,
      generation,
      timeoutMs: remaining(),
      start: {
        ephemeral: true,
        threadSource: 'bot_consolidation',
        cwd: request.projectPath,
        sandbox: 'read-only',
        approvalPolicy: 'never',
        config: isolatedConfig,
        baseInstructions: request.systemPrompt,
        developerInstructions: '',
        dynamicTools: [],
        environments: [],
        runtimeWorkspaceRoots: [],
        selectedCapabilityRoots: [],
      },
      onNotification: (method, params) => {
        if (params.threadId !== borrowed?.threadId) {
          return;
        }
        if (method === 'thread/tokenUsage/updated') {
          const tokenUsage = readObjectRecord(params.tokenUsage);
          const bucket = readObjectRecord(tokenUsage?.total) ?? readObjectRecord(tokenUsage?.last);
          if (bucket) {
            capturedUsage = normalizeEphemeralUsage({
              inputTokens: bucket.inputTokens,
              outputTokens: bucket.outputTokens,
              cacheReadTokens: bucket.cachedInputTokens,
              totalTokens: bucket.totalTokens,
            });
          }
          return;
        }
        const eventTurn = typeof params.turnId === 'string'
          ? params.turnId
          : readObjectRecord(params.turn)?.id;
        if (typeof eventTurn !== 'string') {
          return;
        }
        if (method === 'turn/started') {
          announcedTurnId ??= eventTurn;
        } else if (method === 'item/completed') {
          const item = readObjectRecord(params.item);
          if (item?.type === 'agentMessage' && item.phase !== 'commentary' && typeof item.text === 'string') {
            if (Buffer.byteLength(item.text, 'utf8') > MAX_CODEX_OUTPUT_BYTES || items.size > 16) {
              fail(promptError('CODEX_EPHEMERAL_OUTPUT_TOO_LARGE', 'Codex auxiliary output exceeded size limit.'));
              return;
            }
            items.set(eventTurn, item.text);
          }
        } else if (method === 'turn/completed') {
          if (terminals.size > 16) {
            fail(promptError('CODEX_EPHEMERAL_OUTPUT_TOO_LARGE', 'Codex auxiliary turn count exceeded limit.'));
            return;
          }
          terminals.set(eventTurn, String(readObjectRecord(params.turn)?.status));
          checkTerminal();
        }
      },
      onRequest: () => undefined,
      onDisposed: () => fail(promptError('CODEX_EPHEMERAL_PROCESS_LOST', 'Codex process exited during consolidation.')),
    });

    borrowed = await bounded(pendingBorrow);
    if (
      readObjectRecord(borrowed.startResult.sandbox)?.type !== 'readOnly'
      || readObjectRecord(borrowed.startResult.thread)?.ephemeral !== true
    ) {
      throw promptError('CODEX_EPHEMERAL_ISOLATION', 'Codex auxiliary thread did not satisfy read-only ephemeral isolation.');
    }

    const startParams: AnyRecord = {
      threadId: borrowed.threadId,
      ...(request.model?.trim() ? { model: request.model.trim() } : {}),
      ...(request.effort?.trim() ? { effort: request.effort.trim() } : {}),
      input: [{ type: 'text', text: request.userPrompt }],
      ...(request.outputSchema ? { outputSchema: request.outputSchema } : {}),
    };
    const started = readObjectRecord(
      await bounded(borrowed.call('turn/start', startParams, { timeoutMs: remaining() })),
    );
    const startedTurnId = readObjectRecord(started?.turn)?.id;
    if (typeof startedTurnId !== 'string' || !startedTurnId) {
      throw promptError('CODEX_EPHEMERAL_TURN_INVALID', 'Codex auxiliary turn/start returned no turn id.');
    }
    turnId = startedTurnId;
    checkTerminal();
    await bounded(completed);
    remaining();

    const text = (items.get(turnId) ?? '').trim();
    if (!text) {
      throw promptError('CODEX_EPHEMERAL_EMPTY', 'Codex auxiliary thread returned empty text.');
    }
    return {
      text,
      provider: 'codex',
      mode,
      durationMs: Math.max(0, Date.now() - startedAtMs),
      usage: capturedUsage,
    };
  } finally {
    dispose();
    if (borrowed) {
      await cleanupBorrow(borrowed);
    } else if (pendingBorrow) {
      void pendingBorrow.then(cleanupBorrow).catch((error: unknown) => {
        console.warn('[EphemeralPrompt] Late Codex auxiliary borrow failed during cleanup:', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }
    if (ownedWorker) {
      deps.releaseCodexResidentSession(ownedWorker.key, {
        dispose: true,
        generation: ownedWorker.generation,
      });
    } else if (pendingWorker) {
      void pendingWorker
        .then((late) => deps.releaseCodexResidentSession(late.key, { dispose: true, generation: late.generation }))
        .catch((error: unknown) => {
          console.warn('[EphemeralPrompt] Late Codex transient worker startup failed during cleanup:', {
            error: error instanceof Error ? error.message : String(error),
          });
        });
    }
  }
}

async function runClaudeEphemeralPrompt(
  request: EphemeralAgentPromptRequest,
  deps: EphemeralAgentPromptDependencies,
): Promise<EphemeralAgentPromptResult> {
  const startedAtMs = Date.now();
  let capturedUsage: BotActivityUsage | null = null;
  const { controller, remaining, dispose } = createDeadlineController(
    request.signal,
    request.timeoutMs ?? DEFAULT_EPHEMERAL_TIMEOUT_MS,
  );
  remaining();

  let releasePrompt: () => void = () => {};
  const holdPrompt = new Promise<void>((resolve) => {
    releasePrompt = resolve;
  });
  const promptStream = (async function* () {
    yield {
      type: 'user',
      message: { role: 'user', content: request.userPrompt },
      parent_tool_use_id: null,
    };
    await holdPrompt;
  })();

  const queryOptions: AnyRecord = {
    persistSession: false,
    tools: [],
    allowedTools: [],
    permissionMode: 'dontAsk',
    settingSources: [],
    strictMcpConfig: true,
    maxTurns: 1,
    includePartialMessages: true,
    cwd: request.projectPath,
    abortController: controller,
    pathToClaudeCodeExecutable: resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH),
    systemPrompt: request.systemPrompt,
    ...(request.model?.trim() ? { model: request.model.trim() } : {}),
  };

  let streamedText = '';
  let assistantText = '';
  let resultText = '';

  try {
    const queryInstance = deps.createClaudeQuery({
      prompt: promptStream,
      options: queryOptions,
    }) as AsyncIterable<AnyRecord>;

    for await (const message of queryInstance) {
      if (controller.signal.aborted) {
        throw promptError('EPHEMERAL_PROMPT_ABORTED', 'Claude ephemeral prompt was aborted.', 499);
      }

      if (message.type === 'stream_event' && !message.parent_tool_use_id) {
        const event = readObjectRecord(message.event);
        const delta = readObjectRecord(event?.delta);
        if (event?.type === 'content_block_delta' && delta?.type === 'text_delta' && typeof delta.text === 'string') {
          streamedText += delta.text;
        }
        continue;
      }

      if (message.type === 'assistant' && !message.parent_tool_use_id) {
        const content = readObjectRecord(message.message)?.content;
        if (Array.isArray(content)) {
          const blocks: string[] = [];
          for (const block of content) {
            const record = readObjectRecord(block);
            if (record?.type === 'text' && typeof record.text === 'string') {
              blocks.push(record.text);
            }
          }
          if (blocks.length > 0) {
            assistantText = blocks.join('');
          }
        }
        continue;
      }

      if (message.type === 'result') {
        const usageObj = readObjectRecord(message.usage);
        if (usageObj || message.total_cost_usd !== undefined) {
          capturedUsage = normalizeEphemeralUsage({
            inputTokens: usageObj?.input_tokens,
            outputTokens: usageObj?.output_tokens,
            cacheReadTokens: usageObj?.cache_read_input_tokens,
            costUsd: message.total_cost_usd,
          });
        }
        if (typeof message.result === 'string' && message.result.trim()) {
          resultText = message.result;
        }
        if (message.subtype !== 'success' && !streamedText.trim() && !assistantText.trim() && !resultText.trim()) {
          throw promptError(
            'CLAUDE_EPHEMERAL_FAILED',
            `Claude ephemeral prompt ended with subtype "${String(message.subtype)}".`,
          );
        }
        break;
      }
    }

    remaining();
    const finalText = (assistantText || streamedText || resultText).trim();
    if (!finalText) {
      throw promptError('CLAUDE_EPHEMERAL_EMPTY', 'Claude ephemeral prompt returned empty text.');
    }
    return {
      text: finalText,
      provider: 'claude',
      mode: 'claude-ephemeral',
      durationMs: Math.max(0, Date.now() - startedAtMs),
      usage: capturedUsage,
    };
  } finally {
    releasePrompt();
    dispose();
  }
}

async function runRuntimeOneShotPrompt(
  provider: 'zcode' | 'antigravity',
  request: EphemeralAgentPromptRequest,
  deps: EphemeralAgentPromptDependencies,
): Promise<EphemeralAgentPromptResult> {
  const startedAtMs = Date.now();
  let capturedUsage: BotActivityUsage | null = null;
  const { controller, remaining, dispose } = createDeadlineController(
    request.signal,
    request.timeoutMs ?? DEFAULT_EPHEMERAL_TIMEOUT_MS,
  );
  remaining();

  // Synthetic unpersisted session key: never written to `sessions` DB so it never enters the sidebar.
  const ephemeralSessionId = `bot-consolidate-${provider}-${randomUUID()}`;
  let capturedNativeSessionId: string | null = null;
  let streamedText = '';
  let finalTextBlock = '';
  let runtimeError: string | null = null;

  const onAbort = () => {
    void deps.abortProviderRuntime(provider, ephemeralSessionId).catch((error: unknown) => {
      console.warn('[EphemeralPrompt] Failed to abort ephemeral runtime session:', {
        provider,
        sessionId: ephemeralSessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    });
  };
  controller.signal.addEventListener('abort', onAbort, { once: true });

  const captureNativeSessionId = (rawId: string): void => {
    const nativeId = rawId.trim();
    if (!nativeId || nativeId === ephemeralSessionId) {
      return;
    }
    const isNewCapture = capturedNativeSessionId !== nativeId;
    capturedNativeSessionId ??= nativeId;
    if (isNewCapture) {
      markEphemeralNativeSession(provider, nativeId);
      // Remove any shadow row the filesystem watcher may have indexed before
      // the runtime announced `nativeId` back to us.
      deps.removeShadowedEphemeralSession(provider, nativeId);
    }
  };

  const writer: ProviderRuntimeWriter = {
    send(payload: unknown): void {
      const frame = readObjectRecord(payload);
      if (!frame) {
        return;
      }
      if (frame.kind === 'session_created' && typeof frame.sessionId === 'string' && frame.sessionId.trim()) {
        captureNativeSessionId(frame.sessionId);
        return;
      }
      if (frame.kind === 'stream_delta' && typeof frame.content === 'string') {
        streamedText += frame.content;
        return;
      }
      if (
        frame.kind === 'text'
        && frame.role !== 'user'
        && frame.isCompactSummary !== true
        && typeof frame.content === 'string'
        && frame.content.trim()
      ) {
        finalTextBlock = frame.content;
        return;
      }
      if (frame.kind === 'status' && frame.text === 'token_budget') {
        const budget = readObjectRecord(frame.tokenBudget);
        if (budget) {
          capturedUsage = normalizeEphemeralUsage({
            inputTokens: budget.inputTokens,
            outputTokens: budget.outputTokens,
            cacheReadTokens: budget.cacheReadTokens,
            totalTokens: budget.totalTokens ?? budget.used,
            costUsd: budget.costUsd,
          });
        }
        return;
      }
      if (frame.kind === 'complete') {
        const tokens = readObjectRecord(frame.tokens);
        if (tokens) {
          capturedUsage = normalizeEphemeralUsage({
            inputTokens: tokens.inputTokens ?? tokens.input,
            outputTokens: tokens.outputTokens ?? tokens.output,
            cacheReadTokens: tokens.cacheReadTokens ?? tokens.cachedInputTokens,
            totalTokens: tokens.totalTokens ?? tokens.total,
            costUsd: tokens.costUsd ?? frame.costUsd,
          });
        }
        return;
      }
      if (frame.kind === 'error' && typeof frame.content === 'string' && frame.content.trim()) {
        runtimeError = frame.content.trim();
      }
    },
    setSessionId(nativeId: string): void {
      if (nativeId && nativeId.trim()) {
        captureNativeSessionId(nativeId);
      }
    },
  };

  const combinedCommand = [
    request.systemPrompt.trim(),
    '',
    request.userPrompt.trim(),
  ].join('\n');

  let runSettled = false;
  let purgeScheduled = false;
  let deferPurgeUntilRunSettles = false;
  const triggerPurgeIfCaptured = (): void => {
    if (purgeScheduled || !capturedNativeSessionId || capturedNativeSessionId === ephemeralSessionId) {
      return;
    }
    purgeScheduled = true;
    const nativeId = capturedNativeSessionId;
    const purgePromise = provider === 'zcode'
      ? deps.purgeZCodeNativeSession(nativeId)
      : deps.purgeAntigravityNativeSession(nativeId);

    void purgePromise
      .then(() => {
        deps.removeShadowedEphemeralSession(provider, nativeId);
        unmarkEphemeralNativeSession(provider, nativeId);
      })
      .catch((error: unknown) => {
        console.warn(
          provider === 'zcode'
            ? '[EphemeralPrompt] Failed to purge temporary ZCode session storage:'
            : '[EphemeralPrompt] Failed to purge temporary Antigravity session storage:',
          {
            nativeSessionId: nativeId,
            error: error instanceof Error ? error.message : String(error),
          },
        );
        deps.removeShadowedEphemeralSession(provider, nativeId);
      });
  };

  const runPromise = Promise.resolve()
    .then(() =>
      deps.runProviderRuntime(
        provider,
        combinedCommand,
        {
          sessionId: ephemeralSessionId,
          forceNewSession: true,
          cwd: request.projectPath,
          projectPath: request.projectPath,
          // Use `default` + `unattended: true` so neither engine injects `/plan`
          // planning instructions into structured-extraction prompts; ZCode also
          // strips built-in tools via `toolAllowlist: []` and both runtimes reject
          // any interactive permission/input request while unattended.
          permissionMode: 'default',
          residentBetweenTurns: false,
          suppressNotifications: true,
          unattended: true,
          disableMcp: true,
          ...(provider === 'zcode' ? { toolAllowlist: [] } : {}),
          ...(request.model?.trim() ? { model: request.model.trim() } : {}),
          ...(request.effort?.trim() ? { effort: request.effort.trim() } : {}),
        },
        writer,
      ),
    )
    .finally(() => {
      runSettled = true;
      if (deferPurgeUntilRunSettles) {
        triggerPurgeIfCaptured();
      }
    });
  // Keep aborted/rejected background runs from raising unhandled rejections after `awaitWithAbort` exits.
  void runPromise.catch(() => undefined);

  try {
    await awaitWithAbort(runPromise, controller.signal);

    remaining();
    const text = (finalTextBlock || streamedText).trim();
    if (!text) {
      throw promptError(
        `${provider.toUpperCase()}_EPHEMERAL_EMPTY`,
        runtimeError || `${provider} one-shot prompt returned empty text.`,
      );
    }

    return {
      text,
      provider,
      mode: provider === 'zcode' ? 'zcode-oneshot' : 'antigravity-oneshot',
      durationMs: Math.max(0, Date.now() - startedAtMs),
      usage: capturedUsage,
    };
  } finally {
    controller.signal.removeEventListener('abort', onAbort);
    dispose();
    if (runSettled) {
      triggerPurgeIfCaptured();
    } else {
      deferPurgeUntilRunSettles = true;
    }
  }
}

async function runOpenCodeGeneratePrompt(
  request: EphemeralAgentPromptRequest,
  deps: EphemeralAgentPromptDependencies,
): Promise<EphemeralAgentPromptResult> {
  const startedAtMs = Date.now();
  let capturedUsage: BotActivityUsage | null = null;
  const { controller, remaining, dispose } = createDeadlineController(
    request.signal,
    request.timeoutMs ?? DEFAULT_EPHEMERAL_TIMEOUT_MS,
  );

  let nativeSessionId: string | null = null;
  const run = deps.runOpenCodePrompt({
    directory: request.projectPath,
    prompt: [request.systemPrompt.trim(), '', request.userPrompt.trim()].join('\n'),
    model: request.model,
    effort: request.effort,
    signal: controller.signal,
    onSessionCreated: (id) => {
      nativeSessionId = id;
      markEphemeralNativeSession('opencode', id);
    },
  }).finally(() => {
    if (nativeSessionId) {
      // The watcher may have indexed the session before it was marked.
      deps.removeShadowedEphemeralSession('opencode', nativeSessionId);
      unmarkEphemeralNativeSession('opencode', nativeSessionId);
    }
  });
  // An aborted run still deletes its session after the caller has moved on.
  void run.catch(() => undefined);

  try {
    const text = (await awaitWithAbort(run, controller.signal)).trim();
    remaining();
    if (!text) {
      throw promptError('OPENCODE_EPHEMERAL_EMPTY', 'OpenCode returned empty text.');
    }
    return {
      text,
      provider: 'opencode',
      mode: 'opencode-generate',
      durationMs: Math.max(0, Date.now() - startedAtMs),
      usage: null,
    };
  } finally {
    dispose();
  }
}

/**
 * Executes a single-turn, tool-less ephemeral prompt against the Bot's local Coordinator engine
 * (`codex` / `claude` / `zcode` / `antigravity` / `opencode`), honoring `request.signal` for immediate preemption.
 */
export async function runEphemeralAgentPrompt(
  request: EphemeralAgentPromptRequest,
  dependencyOverrides: Partial<EphemeralAgentPromptDependencies> = {},
): Promise<EphemeralAgentPromptResult> {
  if (request.signal.aborted) {
    throw promptError('EPHEMERAL_PROMPT_ABORTED', 'Ephemeral agent prompt was aborted before start.', 499);
  }
  const deps: EphemeralAgentPromptDependencies = {
    ...defaultDependencies,
    ...dependencyOverrides,
  };

  switch (request.provider) {
    case 'codex':
      return runCodexEphemeralPrompt(request, deps);
    case 'claude':
      return runClaudeEphemeralPrompt(request, deps);
    case 'zcode':
      return runRuntimeOneShotPrompt('zcode', request, deps);
    case 'antigravity':
      return runRuntimeOneShotPrompt('antigravity', request, deps);
    case 'opencode':
      return runOpenCodeGeneratePrompt(request, deps);
  }
}
