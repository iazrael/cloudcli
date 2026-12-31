/**
 * Composition root for the unified execution & multi-agent orchestration module.
 *
 * Consumers: `server/index.ts` and `server/modules/execution/tests/`.
 */

import path from 'node:path';

import { getCloudCliDataDir } from '@/shared/index.js';
import { projectsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { providerModelsService, providerRuntimeService, sessionsService } from '@/modules/providers/index.js';
import { broadcastSessionUpserted, chatRunRegistry, emitRuntimeFailureFallback, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { LLMProvider, NormalizedMessage } from '@/shared/types.js';

import { getExecutionSettings } from './execution-settings.service.js';
import { createExecutionCallbackDispatcher } from './execution-callback-dispatcher.service.js';
import { createExecutionKernel } from './execution-kernel.service.js';
import { getManagedMcpToken, syncManagedMcpRegistration } from './execution-managed-mcp.service.js';
import { createExecutionMcpRouter, createExecutionRestRouter, createExecutionSettingsRouter } from './execution.routes.js';

const STOP_CONFIRMATION_MS = 5_000;

function readExternalRoots(): string[] {
  try {
    const parsed = JSON.parse(process.env.CLOUDCLI_EXECUTION_ROOTS ?? '[]') as unknown;
    return Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
      : [];
  } catch (error) {
    console.warn('[Execution] Invalid execution roots configuration', error instanceof Error ? error.name : 'unknown');
    return [];
  }
}

/** Creates and wires the unified execution module (kernel, dispatcher, and routers). */
export function createExecutionModule(overrides: {
  runtime?: typeof providerRuntimeService;
  models?: typeof providerModelsService;
  directory?: string;
  externalToken?: string;
  externalRoots?: string[];
  /** Injectable managed-MCP reconcile so tests never touch real engine configs. */
  syncManagedMcp?: () => Promise<unknown>;
  /** Optional Bot-level busy predicate injected by `server/index.ts` so callbacks never preempt an active Bot turn. */
  isBotBusy?: (sessionId: string) => boolean;
  onTasksChanged?: (coordinatorSessionId: string | null, taskId: string) => void;
} = {}) {
  const runtime = overrides.runtime ?? providerRuntimeService;
  const models = overrides.models ?? providerModelsService;
  const externalToken = overrides.externalToken ?? process.env.CLOUDCLI_EXECUTION_TOKEN;
  const externalRoots = () => overrides.externalRoots ?? readExternalRoots();

  let kernelInstance: ReturnType<typeof createExecutionKernel> | undefined;
  let dispatcherInstance: ReturnType<typeof createExecutionCallbackDispatcher> | undefined;

  // Interactive admission runs after the websocket has registered this turn, before provider launch.
  const isSessionBusy = (sessionId: string, manualTurn = false) => (
    (!manualTurn && chatRunRegistry.isProcessing(sessionId))
    || runtime.hasSessionWork(sessionId)
    || runtime.hasBackgroundWork(sessionId)
  );

  const getDispatcher = () => {
    if (dispatcherInstance) return dispatcherInstance;
    dispatcherInstance = createExecutionCallbackDispatcher({
      isCoordinatorBusy: id => !getExecutionSettings().enabled || isSessionBusy(id) || (overrides.isBotBusy?.(id) ?? false),
      isCoordinatorArchivedOrMissing: (sessionId) => {
        const row = sessionsDb.getSessionById(sessionId);
        return !row || Boolean(row.isArchived);
      },
      getCoordinatorUserId: () => userDb.getFirstUser()?.id ?? null,
      deliverMessage: async (input) => runDetachedChatTurn(
        {
          sessionId: input.coordinatorSessionId,
          userId: input.userId,
          content: input.content,
          interruptActiveRun: false,
          botRunSource: 'callback',
        },
        { runtime },
      ),
    });
    return dispatcherInstance;
  };

  const getKernel = () => {
    if (kernelInstance) return kernelInstance;
    const directory = overrides.directory
      ?? process.env.CLOUDCLI_EXECUTION_DIR
      ?? path.join(getCloudCliDataDir(), 'executions');

    kernelInstance = createExecutionKernel({
      directory,
      externalRoots: externalRoots(),
      defaultUserId: () => userDb.getFirstUser()?.id ?? null,
      capabilities: async (requestedProvider) => {
        const providers = (await runtime.listExecutionProviders()).filter(
          (entry) => !requestedProvider || entry.provider === requestedProvider,
        );
        return Promise.all(providers.map(async (entry) => {
          let optionValues: string[] = [];
          let defaultModel: string | null = null;
          if (entry.installed) {
            try {
              const catalog = await models.getProviderModels(entry.provider);
              optionValues = catalog.OPTIONS.map((model) => model.value);
              defaultModel = catalog.DEFAULT ?? optionValues[0] ?? null;
            } catch (error) {
              console.warn('[Execution] Could not load provider model catalog', error instanceof Error ? error.name : 'unknown');
              optionValues = [];
              defaultModel = null;
            }
          }
          return {
            provider: entry.provider,
            maxConcurrency: entry.maxConcurrency,
            installed: entry.installed,
            supportsTaskExecution: entry.supportsTaskExecution,
            supportsCoordinator: entry.supportsCoordinator,
            models: optionValues,
            defaultModel,
          };
        }));
      },
      modelEfforts: async (provider) => {
        try {
          const catalog = await models.getProviderModels(provider as LLMProvider);
          return Object.fromEntries(catalog.OPTIONS.map((option) => [
            option.value,
            option.effort?.values?.map((entry) => entry.value) ?? [],
          ]));
        } catch (error) {
          console.warn('[Execution] Could not load effort tiers', error instanceof Error ? error.name : 'unknown');
          return {};
        }
      },
      createWorkerSession: (input) => {
        if (input.external) projectsDb.createProjectPath(input.projectPath, null);
        const sessionId = sessionsService.createAppSession(input.provider, input.projectPath, input.prompt, {
          ...(input.worktree ? { worktree: input.worktree } : {}),
        }).sessionId;
        // Persist the task's autonomy mode on the session row: the composer
        // restores it from the server (localStorage never has worker
        // sessions), so a manual rework turn cannot silently drop from
        // bypassPermissions back to asking for every command.
        if (input.permissionMode) {
          sessionsDb.setSessionPermissionMode(sessionId, input.permissionMode);
        }
        return sessionId;
      },
      getSession: (sessionId) => sessionsDb.getSessionById(sessionId),
      isSessionBusy,
      onTasksChanged: overrides.onTasksChanged,
      onCallbackEnqueued: () => {
        getDispatcher().nudge();
      },
      launchRun: (input, onEvent) => {
        const row = sessionsDb.getSessionById(input.workerSessionId);
        const userId = input.userId ?? userDb.getFirstUser()?.id;
        if (!row || userId === undefined || userId === null) {
          throw new Error('执行需要有效的应用会话和本机用户');
        }
        let terminal = false;
        let failed = false;
        let aborted = false;
        let runtimeSettled = false;
        let stopDeadline: number | undefined;
        let cancelAccepted = false;
        let abortsInFlight = 0;
        let closed = false;
        let identityMismatch = false;
        let error: string | undefined;

        // A freshly created worker session has zero persisted rows, so passing
        // `baseRowId: null` lets mid-run subscribers anchor replayed `local_exec_*`
        // prompts at turn start even after the transcript exceeds one page.
        const isFreshSession = !input.strictResume && !row.provider_session_id;
        const run = chatRunRegistry.startRun({
          appSessionId: input.workerSessionId,
          provider: input.provider,
          providerSessionId: row.provider_session_id,
          userId,
          connection: null,
          ...(isFreshSession ? { baseRowId: null } : {}),
        });
        if (!run) {
          throw new Error('该会话正在运行');
        }

        const captureSessionId = (nativeId: string) => {
          if (closed) return;
          if (row.provider_session_id && nativeId !== row.provider_session_id) {
            identityMismatch = true;
            failed = true;
            error = '引擎返回了不同的原生会话，已拒绝替换并请求停止';
            void runtime.abort(input.provider, input.workerSessionId).catch((caught: unknown) => {
              console.error('[Execution] 会话替换后的停止失败', caught);
            });
            return;
          }
          run.writer.setSessionId(nativeId);
        };

        const writer = {
          userId,
          isWebSocketWriter: true,
          setSessionId: captureSessionId,
          send(data: unknown) {
            if (closed) return;
            const message = data as NormalizedMessage;
            if (message.kind === 'session_created') {
              const nativeId = message.newSessionId ?? message.sessionId;
              if (nativeId) captureSessionId(nativeId);
            }
            if (message.kind === 'complete') {
              terminal = true;
              aborted ||= message.aborted === true;
              failed ||= (message.exitCode ?? 0) !== 0;
            }
            if (message.kind === 'error') {
              error = typeof message.content === 'string' ? message.content : '引擎报错';
            }
            onEvent({ ...message, sessionId: input.workerSessionId });
            // Keep the chat session busy while background work finishes; `done` emits the final complete frame.
            if (message.kind !== 'complete' && !identityMismatch) {
              run.writer.send(data);
            }
          },
        };

        models.setSessionModel(input.provider, input.workerSessionId, input.model);
        if (input.effort) {
          models.setSessionEffort(input.provider, input.workerSessionId, input.effort);
        }
        void broadcastSessionUpserted(input.workerSessionId).catch((caught: unknown) => {
          console.error('[Execution] 会话广播失败', caught);
        });

        // Orchestrated runs start without a client-side optimistic bubble or a
        // fresh `chat_subscribed` ack. Mirror the voice path's `local_*` prompt
        // row so open Worker tabs display the dispatched instruction at once and
        // reconcile it seamlessly with engine echoes / persisted history, then
        // announce the active run state so the composer shows processing.
        const launchedAt = new Date().toISOString();
        if (input.prompt.trim().length > 0) {
          run.writer.send({
            id: `local_exec_${run.runId}`,
            kind: 'text',
            role: 'user',
            content: input.prompt,
            provider: input.provider,
            sessionId: input.workerSessionId,
            timestamp: launchedAt,
          });
        }
        run.writer.send({
          id: `vol_exec_status_${run.runId}`,
          kind: 'status',
          text: 'activity_state',
          activityState: { queued: false, reporting: false },
          provider: input.provider,
          sessionId: input.workerSessionId,
          timestamp: launchedAt,
        });

        void (async () => {
          try {
            const result = await runtime.run(
              input.provider,
              input.prompt,
              {
                sessionId: input.workerSessionId,
                cwd: input.cwd,
                projectPath: input.projectPath,
                model: input.model,
                ...(input.effort ? { effort: input.effort } : {}),
                permissionMode: input.permissionMode,
                skipPermissions: input.permissionMode === 'bypassPermissions',
                strictResume: input.strictResume,
                residentBetweenTurns: false,
                suppressNotifications: true,
              },
              writer,
            );
            if (terminal && result && typeof result === 'object' && 'success' in result && result.success === false) {
              failed = true;
            }
          } catch (caught) {
            error = caught instanceof Error ? caught.message : '引擎执行失败';
            failed = true;
          } finally {
            runtimeSettled = true;
          }
        })();

        const done = (async () => {
          // Claude can finish an accepted abort without a complete frame. Neither
          // the abort acknowledgement nor the end of the stream alone proves exit.
          let stopped = false;
          while (true) {
            const cancelled = aborted || run.endReason === 'client_abort';
            const idle = runtimeSettled && !runtime.hasBackgroundWork(input.workerSessionId)
              && !runtime.hasSessionWork(input.workerSessionId);
            if (!terminal && error && runtimeSettled) break;
            if (idle && (terminal || cancelled || cancelAccepted)) {
              stopped = true;
              aborted = cancelled || (!terminal && cancelAccepted);
              break;
            }
            // The engine confirmed the stop and emitted its terminal frame: the
            // stop is proven even while the session drains leftover work (a
            // command the engine backgrounded mid-turn, a late watcher). Settling
            // that as unconfirmed would brick the task — interrupted tasks accept
            // no continue, cleanup, or cancel. Cleanup and merge still re-check
            // live session work, so nothing merges while the tree is in motion.
            if (terminal && cancelled && runtimeSettled) {
              stopped = true;
              aborted = true;
              break;
            }
            if (cancelled || (runtimeSettled && !terminal)) {
              stopDeadline ??= Date.now() + STOP_CONFIRMATION_MS;
            }
            if (stopDeadline !== undefined && Date.now() >= stopDeadline) {
              // Deadline expiry means the stop itself was never proven — unless
              // the engine already proved it with an aborted terminal frame and
              // only the runtime promise is late unwinding. Keep that proven
              // stop: an unconfirmed settle here is the task-brick this loop
              // exists to avoid, and cleanup/merge re-check live work anyway.
              stopped = terminal && cancelled;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, 100));
          }
          closed = true;
          if (!stopped) {
            const message = error ?? '执行未确认停止，已保留工作树';
            emitRuntimeFailureFallback(run, { provider: input.provider, sessionId: input.workerSessionId, message });
            chatRunRegistry.completeRunIfCurrent(run, { exitCode: 1, reason: 'dispatch_failed' });
            return { success: false, stopped: false, error: message };
          }

          chatRunRegistry.completeRunIfCurrent(run, {
            exitCode: failed ? 1 : 0,
            aborted,
            reason: aborted ? 'client_abort' : failed ? 'engine_failed' : 'engine_completed',
          });
          // Free heavy per-session resident processes (Claude / Codex / Antigravity) once worker work is zero.
          runtime.releaseSession?.(input.workerSessionId);
          return {
            success: !failed && !aborted,
            stopped: true,
            cancelled: aborted,
            ...(failed && error ? { error } : {}),
          };
        })();

        return {
          done,
          cancel: async () => {
            if (closed) return false;
            stopDeadline ??= Date.now() + STOP_CONFIRMATION_MS;
            abortsInFlight += 1;
            const request = runtime.abort(input.provider, input.workerSessionId).finally(() => {
              abortsInFlight -= 1;
            }).then((accepted) => {
              cancelAccepted ||= accepted;
              // A refused stop leaves the engine executing normally — but only
              // once every in-flight abort has answered: a concurrent cancel's
              // refusal must not clear the deadline an accepted abort depends on.
              if (!cancelAccepted && abortsInFlight === 0) stopDeadline = undefined;
              return accepted;
            });
            return Promise.race([request, done.then(() => cancelAccepted)]);
          },
        };
      },
    });
    return kernelInstance;
  };

  // The managed bridge registration rewrites real engine config files, so the
  // settings toggle and every module test can redirect it.
  const reconcileManagedMcp = (): Promise<unknown> => (overrides.syncManagedMcp ?? syncManagedMcpRegistration)();

  return {
    router: createExecutionMcpRouter({
      externalToken,
      managedToken: getManagedMcpToken,
      externalRoots,
      isSessionBusy,
      defaultUserId: () => userDb.getFirstUser()?.id ?? null,
      kernel: getKernel,
    }),
    restRouter: createExecutionRestRouter({ kernel: getKernel }),
    settingsRouter: createExecutionSettingsRouter(() => {
      getKernel().drain();
      getDispatcher().nudge();
      void reconcileManagedMcp().catch((error) => {
        console.error('[Execution] Managed MCP reconcile failed', error);
      });
    }),
    service: getKernel,
    kernel: getKernel,
    start() {
      getKernel().initialize();
      getDispatcher().start();
    },
    async stop() {
      dispatcherInstance?.stop();
      await kernelInstance?.shutdown();
    },
    beforeInteractiveSend: (sessionId: string, prompt: string, requestedPermissionMode?: string) => {
      const run = chatRunRegistry.getRun(sessionId);
      return getKernel().beforeInteractiveSend(sessionId, prompt, async () => {
        if (!run || run.status !== 'running' || chatRunRegistry.getRun(sessionId) !== run) return false;
        const accepted = await runtime.abort(run.provider, sessionId);
        if (accepted) {
          chatRunRegistry.completeRunIfCurrent(run, { exitCode: 0, aborted: true, reason: 'client_abort' });
        }
        return accepted;
      }, requestedPermissionMode);
    },
  };
}
