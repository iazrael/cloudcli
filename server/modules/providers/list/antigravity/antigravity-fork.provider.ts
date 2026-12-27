import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import Database from 'better-sqlite3';

import type { IProviderFork } from '@/shared/interfaces.js';
import type { SideQuestionOutcome, SideQuestionRequest, SideQuestionSink } from '@/shared/types.js';
import {
  AppError,
  SIDE_QUESTION_ANSWER_SEPARATOR,
  errorMessage,
  readObjectRecord,
  readOptionalString,
} from '@/shared/utils.js';
import {
  markEphemeralNativeSession,
  removeShadowedEphemeralSession,
  unmarkEphemeralNativeSession,
} from '@/modules/providers/shared/sessions/ephemeral-native-sessions.js';

import { AntigravityAcpClient } from './antigravity-acp-client.js';
import {
  SIDE_QUESTION_CLI_DIR_NAME,
  checkResumeSource,
  ensureSideQuestionSettingsPinned,
} from './antigravity-acp-session-manager.js';
import {
  getAntigravityBrainRoots,
  getAntigravityCliDataDirArgs,
  getAntigravityConversationDbCandidates,
  getAntigravityDataRoot,
} from './antigravity-data-root.js';
import { tryResolveEnginePath } from './antigravity-engine-path.js';
import {
  findCatalogOptionForModelString,
  resolveAntigravityModelArgs,
} from './antigravity-model-effort.js';
import { AntigravityProviderModels } from './antigravity-models.provider.js';
import { AntigravitySessionsProvider } from './antigravity-sessions.provider.js';
import { buildAntigravitySubprocessEnv } from './antigravity-subprocess-env.js';
import { forkHistoryPath, readCanonicalAntigravityTranscript } from './antigravity-transcript.provider.js';

/**
 * Built-in read-only tools a side question may invoke under `toolPermission:
 * 'strict'`. Everything else (edits, shell commands, subagents, MCP tools,
 * interactive questions) is denied before execution.
 */
const SIDE_QUESTION_READ_ONLY_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'find_by_name',
  'grep_search',
  'list_dir',
  'code_search',
]);

const SIDE_QUESTION_SYSTEM_PROMPT_APPEND =
  'This is a side question asked apart from the ongoing conversation, on a read-only '
  + 'copy of it. Answer briefly using conversation context and read-only lookups if needed. '
  + 'Do not modify files, run commands, spawn subagents, ask interactive questions, or continue the main task.';

const GRACEFUL_CLOSE_TIMEOUT_MS = 3_000;
const ABORT_CANCEL_GRACE_MS = 3_000;

function cleanupShadowedEphemeralRow(nativeSessionId: string): void {
  if (removeShadowedEphemeralSession('antigravity', nativeSessionId)) {
    // Dynamic import breaks the ESM init cycle:
    // antigravity-fork -> websocket barrel -> provider.registry -> antigravity.provider -> antigravity-fork.
    void import('@/modules/websocket/index.js')
      .then(({ broadcastSessionRemoved }) => broadcastSessionRemoved([nativeSessionId]))
      .catch((error: unknown) => {
        console.warn('[Antigravity] Failed to broadcast shadowed ephemeral session removal:', errorMessage(error));
      });
  }
}

async function collectExistingSessionIds(root: string): Promise<Set<string>> {
  const existing = new Set<string>();
  const dirs = [path.join(root, 'conversations'), ...getAntigravityBrainRoots()];
  for (const dir of dirs) {
    try {
      for (const entry of await fs.readdir(dir)) {
        existing.add(entry);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
  }
  return existing;
}

type PermissionHandler = (request: { id: number | string; method: string; params: unknown }) => unknown;

async function withFork<T>(
  options: {
    source: string;
    cwd: string;
    anchor?: string;
    signal?: AbortSignal;
    disposable: boolean;
    systemPromptAppend?: string;
    onPermissionRequest?: PermissionHandler;
  },
  consume: (
    client: AntigravityAcpClient,
    sessionId: string,
    forkResult: Record<string, unknown>,
  ) => Promise<T>,
  afterExit?: (sessionId: string, consumed: T) => Promise<T>,
): Promise<T> {
  const { source, cwd, anchor, signal, disposable, systemPromptAppend, onPermissionRequest } = options;
  signal?.throwIfAborted();
  if (anchor !== undefined && !/^step-(0|[1-9]\d*)$/.test(anchor)) throw new Error('Invalid Antigravity fork point');
  const enginePath = tryResolveEnginePath();
  if (!enginePath || !cwd || !source) throw new Error('Antigravity needs an installed CLI and an existing session');
  await checkResumeSource(source);
  signal?.throwIfAborted();
  if (disposable) {
    await ensureSideQuestionSettingsPinned(cwd);
    signal?.throwIfAborted();
  }
  const existing = await collectExistingSessionIds(getAntigravityDataRoot());
  const client = new AntigravityAcpClient({
    enginePath,
    cwd,
    env: buildAntigravitySubprocessEnv(),
    args: disposable
      ? ['acp', ...getAntigravityCliDataDirArgs(), '--cli_dir_name', SIDE_QUESTION_CLI_DIR_NAME, '--sandbox', '--include-default-customizations=false']
      : ['acp', ...getAntigravityCliDataDirArgs(), '--include-default-customizations=false'],
  });
  let child: string | undefined;
  let committed = false;
  let shutDown = false;
  let abortFallbackTimer: NodeJS.Timeout | undefined;
  const abort = () => {
    if (child && !client.isClosed()) {
      client.notify('session/cancel', { sessionId: child });
      abortFallbackTimer ??= setTimeout(() => client.close(), ABORT_CANCEL_GRACE_MS);
      abortFallbackTimer.unref();
    } else {
      client.close();
    }
  };
  const shutdownClient = async () => {
    if (shutDown) return;
    shutDown = true;
    clearTimeout(abortFallbackTimer);
    abortFallbackTimer = undefined;
    if (child && !client.isClosed()) {
      await client.request('session/close', { sessionId: child }, GRACEFUL_CLOSE_TIMEOUT_MS).catch((error: unknown) => {
        console.warn('[Antigravity] Fork session close failed, shutting down client:', error instanceof Error ? error.name : 'unknown');
      });
    }
    await client.shutdown(GRACEFUL_CLOSE_TIMEOUT_MS);
  };

  try {
    client.handleServerRequest(
      'session/request_permission',
      onPermissionRequest ?? (() => ({ outcome: { outcome: 'cancel' } })),
    );
    const init = readObjectRecord(await client.request('initialize', { protocolVersion: 1, clientCapabilities: {} }));
    if (!init?.agentCapabilities?.sessionCapabilities?.fork) throw new Error('Upgrade agy to enable session forks');
    if (anchor) {
      // Older versions silently ignore the extension and copy the entire conversation.
      const rawVersion = typeof init.agentInfo?.version === 'string' ? init.agentInfo.version.trim() : '';
      const version = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/.exec(rawVersion);
      if (!version || version[1] === '0' || (version[1] === '1' &&
        (+version[2] < 5 || (+version[2] === 5 && +version[3] < 28)))) {
        throw new Error('Message forks require agy 1.5.28 or later');
      }
    }
    signal?.throwIfAborted();
    const meta: Record<string, unknown> = {};
    if (anchor) {
      meta.jetbrains = { air: { fork: { messageId: anchor } } };
    }
    if (systemPromptAppend) {
      meta.antigravity = { systemPrompt: { append: systemPromptAppend } };
    }
    // Let an in-flight fork settle even on cancellation so cleanup knows its id.
    const result = readObjectRecord(await client.request('session/fork', {
      cwd,
      mcpServers: [],
      sessionId: source,
      ...(Object.keys(meta).length > 0 ? { _meta: meta } : {}),
    }, 60_000));
    const id = result?.sessionId;
    if (typeof id !== 'string' || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id)
      || id === source || existing.has(id) || existing.has(`${id}.db`)) {
      throw new Error('Antigravity did not return a fresh fork id');
    }
    child = id;
    if (disposable) {
      markEphemeralNativeSession('antigravity', id);
      cleanupShadowedEphemeralRow(id);
    }
    if (signal) {
      signal.throwIfAborted();
      signal.addEventListener('abort', abort, { once: true });
    }
    const consumed = await consume(client, id, result ?? {});
    signal?.removeEventListener('abort', abort);
    await shutdownClient();
    const output = afterExit ? await afterExit(id, consumed) : consumed;
    committed = true;
    return output;
  } finally {
    signal?.removeEventListener('abort', abort);
    await shutdownClient();
    if (child && (disposable || !committed)) {
      const removed = await new AntigravitySessionsProvider().cleanupSession(child);
      cleanupShadowedEphemeralRow(child);
      if (disposable) {
        if (removed) {
          unmarkEphemeralNativeSession('antigravity', child);
        } else {
          console.warn('[Antigravity] Could not remove temporary question fork', child);
        }
      } else if (!removed) {
        console.warn('[Antigravity] Could not roll back failed fork session', child);
      }
    }
  }
}

/** Registered by AntigravityProvider for both sidebar and per-turn forks. */
export const antigravityFork: IProviderFork = {
  async forkSession({ providerSessionId, projectPath, upToAnchorId }) {
    try {
      return await withFork<{ providerSessionId: string; jsonlPath: string }>(
        { source: providerSessionId, cwd: projectPath, anchor: upToAnchorId, disposable: false },
        async () => ({ providerSessionId: '', jsonlPath: '' }),
        async (id) => {
          const candidates = getAntigravityConversationDbCandidates(id);
          const dbPath = candidates.find((candidate) => fsSync.existsSync(candidate)) ?? candidates[0];
          const db = new Database(dbPath, { readonly: true, fileMustExist: true });
          let last: unknown;
          try {
            last = db.prepare('SELECT MAX(idx) FROM steps').pluck().get();
          } finally {
            db.close();
          }
          const rows = await readCanonicalAntigravityTranscript(providerSessionId);
          const prefix = typeof last === 'number' && Number.isSafeInteger(last)
            ? rows.filter(({ entry }) => Number.isSafeInteger(entry.step_index) && entry.step_index <= last)
            : [];
          if (prefix.length > 0) {
            const jsonlPath = forkHistoryPath(id);
            await fs.mkdir(path.dirname(jsonlPath), { recursive: true });
            await fs.writeFile(jsonlPath, `${prefix.map(({ entry }) => JSON.stringify(entry)).join('\n')}\n`,
              { flag: 'wx', mode: 0o600 });
          }
          return { providerSessionId: id, jsonlPath: '' };
        },
      );
    } catch (error) {
      throw new AppError(`Antigravity fork failed: ${errorMessage(error)}`, { code: 'FORK_FAILED', statusCode: 502 });
    }
  },
};

function handleSideQuestionPermission(request: { params: unknown }): Record<string, unknown> {
  const params = readObjectRecord(request.params);
  const toolCall = readObjectRecord(params?.toolCall);
  const toolName = readOptionalString(toolCall?.name) ?? '';
  const options = Array.isArray(params?.options)
    ? params.options.map((option) => readObjectRecord(option)).filter((option): option is Record<string, unknown> => Boolean(option))
    : [];
  const allowOption = options.find((option) => option.kind === 'allow_once');
  const denyOption = options.find((option) => option.kind === 'reject_once');
  const allowOptionId = readOptionalString(allowOption?.optionId);
  const denyOptionId = readOptionalString(denyOption?.optionId);

  if (SIDE_QUESTION_READ_ONLY_TOOLS.has(toolName) && allowOptionId) {
    return { outcome: { outcome: 'selected', optionId: allowOptionId } };
  }
  if (denyOptionId) {
    return { outcome: { outcome: 'selected', optionId: denyOptionId } };
  }
  return { outcome: { outcome: 'cancel' } };
}

async function resolveSideQuestionModelTarget(
  requestedModel: string,
  availableModelIds: readonly string[],
): Promise<string | null> {
  if (availableModelIds.includes(requestedModel)) {
    return requestedModel;
  }
  const catalog = await new AntigravityProviderModels().getSupportedModels().catch((error: unknown) => {
    console.warn('[Antigravity] Model catalog unavailable, using requested model:', error instanceof Error ? error.name : 'unknown');
    return null;
  });
  const resolved = catalog ? findCatalogOptionForModelString(requestedModel, catalog.OPTIONS) : null;
  const modelArgs = resolveAntigravityModelArgs(
    requestedModel,
    resolved?.labelTier ?? undefined,
    resolved?.option,
  );
  const candidates = [
    modelArgs.model && modelArgs.effort ? `${modelArgs.model}-${modelArgs.effort}` : null,
    modelArgs.model,
  ].filter((id): id is string => Boolean(id));
  const exact = candidates.find((id) => availableModelIds.includes(id));
  if (exact) return exact;
  return availableModelIds.find((id) => id.startsWith(`${requestedModel}-`)) ?? null;
}

/**
 * Runtime side questions run on a disposable ACP process with an isolated
 * `strict` settings directory (`--cli_dir_name`), allowing only read-only
 * tools through `session/request_permission`. Consumed by
 * `AntigravityRuntimeProvider.askSideQuestion` and tests.
 */
export async function askAntigravitySideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
): Promise<SideQuestionOutcome> {
  let answer = '';
  try {
    await withFork(
      {
        source: request.providerSessionId ?? '',
        cwd: request.projectPath ?? '',
        signal: request.signal,
        disposable: true,
        systemPromptAppend: SIDE_QUESTION_SYSTEM_PROMPT_APPEND,
        onPermissionRequest: handleSideQuestionPermission,
      },
      async (client, sessionId, forkResult) => {
        const modes = readObjectRecord(forkResult.modes);
        const currentModeId = readOptionalString(modes?.currentModeId);
        const availableModeIds = Array.isArray(modes?.availableModes)
          ? modes.availableModes
              .map((mode) => readOptionalString(readObjectRecord(mode)?.id))
              .filter((id): id is string => Boolean(id))
          : [];
        if (currentModeId && currentModeId !== 'default' && availableModeIds.includes('default')) {
          await client.request('session/set_mode', { sessionId, modeId: 'default' });
        }

        const requestedModel = readOptionalString(request.model);
        const models = readObjectRecord(forkResult.models);
        const currentModelId = readOptionalString(models?.currentModelId);
        const availableModelIds = Array.isArray(models?.availableModels)
          ? models.availableModels
              .map((model) => readOptionalString(readObjectRecord(model)?.modelId))
              .filter((id): id is string => Boolean(id))
          : [];
        if (requestedModel && availableModelIds.length > 0) {
          const target = await resolveSideQuestionModelTarget(requestedModel, availableModelIds);
          if (target && target !== currentModelId) {
            try {
              await client.request('session/set_model', { sessionId, modelId: target });
            } catch (error) {
              if (client.isClosed()) throw error;
              console.warn(`[AntigravitySideQuestion] set_model ${target} failed; keeping ${currentModelId}:`, error);
            }
          }
        }

        let sawToolSinceLastText = false;
        const unsubscribe = client.onNotification(({ method, params }) => {
          const frame = readObjectRecord(params);
          if (method !== 'session/update' || frame?.sessionId !== sessionId) return;
          const update = readObjectRecord(frame.update);
          if (update?.sessionUpdate === 'tool_call') {
            if (answer.length > 0) sawToolSinceLastText = true;
            return;
          }
          if (update?.sessionUpdate === 'agent_message_chunk') {
            const content = readObjectRecord(update.content);
            if (content?.type === 'text' && typeof content.text === 'string' && content.text.length > 0) {
              if (sawToolSinceLastText && answer.length > 0 && !/\s$/.test(answer) && !/^\s/.test(content.text)) {
                answer += SIDE_QUESTION_ANSWER_SEPARATOR;
                sink.delta(SIDE_QUESTION_ANSWER_SEPARATOR);
              }
              sawToolSinceLastText = false;
              answer += content.text;
              sink.delta(content.text);
            }
          }
        });

        try {
          const result = readObjectRecord(await client.request('session/prompt', {
            sessionId,
            prompt: [{ type: 'text', text: request.question }],
          }, 120_000));
          if (request.signal.aborted) {
            throw new Error('The side question was aborted.');
          }
          if (result?.stopReason !== 'end_turn' || !answer.trim()) {
            throw new Error('Antigravity side question did not complete');
          }
        } finally {
          unsubscribe();
        }
      },
    );
    return { status: 'done', answer };
  } catch (error) {
    if (request.signal.aborted) {
      return { status: 'error', error: 'The side question was aborted.', answer };
    }
    return { status: 'error', error: errorMessage(error), answer };
  }
}
