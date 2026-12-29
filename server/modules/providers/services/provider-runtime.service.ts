import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { providerModelsService } from '@/modules/providers/services/provider-models.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { keepAwakeService } from '@/modules/system/index.js';
import type { IProvider } from '@/shared/interfaces.js';
import { assertProviderNotRetired, errorMessage, permissionDecisionReceipt } from '@/shared/utils.js';
import type {
  ActiveBackgroundTask,
  ApprovalNoteStatus,
  TaskBridgeEngineCall,
  AnyRecord,
  LLMProvider,
  NormalizedMessage,
  PermissionDecisionReceipt,
  ProviderPermissionDecision,
  ProviderRunFunction,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink,
} from '@/shared/types.js';

type ProviderRuntimeServiceDependencies = {
  listProviders(): IProvider[];
  assertSessionExecutable(sessionId: string): void;
  resolveProvider(provider: string): IProvider;
  resolveProviderSessionId(sessionId: string | null | undefined): string | null;
  resolveTranscriptPath(sessionId: string): string | null;
  resolveResumeModel(
    provider: LLMProvider,
    sessionId: string | undefined,
    requestedModel?: string | null,
  ): Promise<string | undefined>;
  getProviderModels: typeof providerModelsService.getProviderModels;
  /** Takes a keep-awake hold for one run; the returned function releases it. */
  holdKeepAwake(): () => void;
};

const defaultDependencies: ProviderRuntimeServiceDependencies = {
  listProviders: () => providerRegistry.listProviders(),
  assertSessionExecutable: (sessionId) => sessionsService.assertSessionExecutable(sessionId),
  resolveProvider: (provider) => providerRegistry.resolveProvider(provider),
  resolveProviderSessionId: (sessionId) => sessionsService.resolveProviderSessionId(sessionId),
  resolveTranscriptPath: (sessionId) => sessionsService.resolveTranscriptPath(sessionId),
  resolveResumeModel: (provider, sessionId, requestedModel) =>
    providerModelsService.resolveResumeModel(provider, sessionId, requestedModel),
  getProviderModels: (provider) => providerModelsService.getProviderModels(provider),
  holdKeepAwake: () => keepAwakeService.acquire(),
};

/**
 * Creates the application-facing provider runtime dispatcher.
 *
 * The provider registry owns each concrete runtime. This service supplies the
 * registry-backed model/session lookups at execution time so runtime adapters
 * never import services that resolve back through the registry.
 */
export function createProviderRuntimeService(
  dependencyOverrides: Partial<ProviderRuntimeServiceDependencies> = {},
) {
  const dependencies = { ...defaultDependencies, ...dependencyOverrides };

  /**
   * The entry that publishes an event to a session outside any run.
   *
   * The gateway owns it, and the composition root installs it after both
   * modules exist. Until it is installed a runtime has no way to reach a
   * session that has no round in flight.
   */
  let sessionEventPublisher: ((appSessionId: string, message: NormalizedMessage) => void) | undefined;

  /**
   * The entry that issues and revokes the narrow credential a resident
   * process carries.
   *
   * The composition root installs it with the task bridge, so the providers
   * module never imports the task-continuations module.
   */
  let bridgeCredentialIssuer: ((input: {
    userId: string;
    appSessionId: string;
    generation: number;
  }) => { token: string } | null) | undefined;
  let bridgeCredentialRevoker: ((token: string) => void) | undefined;

  /**
   * The entry that records an MCP tool call the engine made.
   *
   * The composition root installs it with the task bridge's registry.
   */
  let engineToolCallRegistrar: ((call: TaskBridgeEngineCall) => void) | undefined;

  const createRuntimeContext = (
    provider: IProvider,
  ): ProviderRuntimeContext => ({
    resolveProviderSessionId: dependencies.resolveProviderSessionId,
    resolveTranscriptPath: dependencies.resolveTranscriptPath,
    resolveResumeModel: (sessionId, requestedModel) =>
      dependencies.resolveResumeModel(provider.id, sessionId, requestedModel),
    getProviderModels: async () => dependencies.getProviderModels(provider.id),
    normalizeMessage: (raw, sessionId) => provider.sessions.normalizeMessage(raw, sessionId),
    publishSessionEvent: (appSessionId, message) => {
      sessionEventPublisher?.(appSessionId, message);
    },
    createBridgeCredential: (input) => bridgeCredentialIssuer?.(input) ?? null,
    revokeBridgeCredential: (token) => {
      bridgeCredentialRevoker?.(token);
    },
    registerEngineToolCall: (call) => {
      engineToolCallRegistrar?.(call);
    },
    resetLiveMessageState: provider.sessions.resetLiveMessageState
      ? (sessionId) => provider.sessions.resetLiveMessageState?.(sessionId)
      : undefined,
    async isProviderInstalled() {
      try {
        return (await provider.auth.getStatus()).installed;
      } catch {
        // Preserve the runtime's original error when installation probing fails.
        return true;
      }
    },
  });

  const run = async (
    providerName: LLMProvider,
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ): Promise<unknown> => {
    assertProviderNotRetired(providerName);
    if (typeof options.sessionId === 'string' && options.sessionId) {
      dependencies.assertSessionExecutable(options.sessionId);
    }
    const provider = dependencies.resolveProvider(providerName);
    // Every run passes through here: chat sends and edits, scheduled messages,
    // the external agent API and commit-message generation. A runtime's
    // promise settles once its work is over, whether it completed, failed or
    // was aborted (Claude's only after the background work it waits for), so
    // the computer is kept awake for exactly that long.
    const releaseKeepAwake = dependencies.holdKeepAwake();
    try {
      return await provider.runtime.run(command, options, writer, createRuntimeContext(provider));
    } finally {
      releaseKeepAwake();
    }
  };

  // Only runtimes that broadcast `background_tasks` can later clear this on the
  // client, so the others never report it.
  const isBackgroundWorkPending = (sessionId: string): boolean => dependencies.listProviders()
    .some((provider) => Boolean(provider.runtime.backgroundTasks?.isPending?.(sessionId)));

  return {
    run,

    /** 供排队调度器判断能否安全尝试续轮，避免替换仍有后台任务的进程。 */
    supportsInputAcceptance(providerName: LLMProvider): boolean {
      return dependencies.resolveProvider(providerName).runtime.supportsInputAcceptance === true;
    },

    /**
     * Installs the entry that publishes an event to a session outside any
     * run. The composition root calls it with the gateway's publisher, so the
     * providers module never imports the websocket module.
     */
    setSessionEventPublisher(publisher: (appSessionId: string, message: NormalizedMessage) => void): void {
      sessionEventPublisher = publisher;
    },

    /**
     * Installs the entry that records an MCP tool call the engine made. The
     * composition root calls it with the task bridge's registry.
     */
    setBridgeCredentialIssuer(issuer: (input: {
      userId: string;
      appSessionId: string;
      generation: number;
    }) => { token: string } | null): void {
      bridgeCredentialIssuer = issuer;
    },

    /**
     * Installs the entry that revokes a bridge credential, for example when
     * the process that carried it is gone.
     */
    setBridgeCredentialRevoker(revoker: (token: string) => void): void {
      bridgeCredentialRevoker = revoker;
    },

    /** Used by server composition to connect observed native calls to task authorization. */
    setEngineToolCallRegistrar(registrar: (call: TaskBridgeEngineCall) => void): void {
      engineToolCallRegistrar = registrar;
    },

    /** execution 模块按注册表发现可派发引擎，安装探测失败时保留可追踪的诊断。 */
    async listExecutionProviders() {
      return Promise.all(dependencies.listProviders().map(async (provider) => {
        try {
          return {
            provider: provider.id,
            // Capacity comes from the engine's own declaration (interface
            // contract); no engine-id branching in the generic service.
            maxConcurrency: provider.runtime.getExecutionMaxConcurrency?.() ?? null,
            installed: Boolean(provider.runtime && (await provider.auth.getStatus()).installed),
            supportsTaskExecution: provider.runtime.supportsTaskExecution === true,
            supportsCoordinator: provider.runtime.supportsCoordinator === true,
          };
        } catch (error) {
          console.warn(`[ProviderRuntime] ${provider.id} 安装探测失败`, error);
          return { provider: provider.id, maxConcurrency: null, installed: false, supportsTaskExecution: false, supportsCoordinator: false };
        }
      }));
    },

    hasRuntime(providerName: string): boolean {
      try {
        return Boolean(dependencies.resolveProvider(providerName).runtime);
      } catch {
        return false;
      }
    },

    getRunner(provider: LLMProvider): ProviderRunFunction {
      return (command, options, writer) => run(provider, command, options, writer);
    },

    /**
     * What the engines report about the session's round.
     */
    getSessionActivity(sessionId: string): { queued: boolean; reporting: boolean } | null {
      for (const provider of dependencies.listProviders()) {
        const activity = provider.runtime.getSessionActivity?.(sessionId);
        if (activity) {
          return activity;
        }
      }
      return null;
    },

    /**
     * Whether any engine still has work in the session.
     */
    hasSessionWork(sessionId: string): boolean {
      return dependencies.listProviders()
        .some((provider) => provider.runtime.hasSessionWork?.(sessionId) === true);
    },

    /**
     * Stops new work from starting in the session, so a caller can look at
     * its state and act on it without a run slipping in.
     */
    closeSessionAdmission(sessionId: string): void {
      for (const provider of dependencies.listProviders()) {
        provider.runtime.closeSessionAdmission?.(sessionId);
      }
    },

    /**
     * Releases the resources the session holds in every engine.
     */
    releaseSession(sessionId: string): void {
      for (const provider of dependencies.listProviders()) {
        provider.runtime.releaseSession?.(sessionId);
      }
    },

    /**
     * Opens the session's admission again in every engine.
     */
    openSessionAdmission(sessionId: string): void {
      for (const provider of dependencies.listProviders()) {
        provider.runtime.openSessionAdmission?.(sessionId);
      }
    },

    async abort(providerName: LLMProvider, sessionId: string): Promise<boolean> {
      return Boolean(await dependencies.resolveProvider(providerName).runtime.abort(sessionId));
    },

    async stopBackgroundTask(providerName: LLMProvider, sessionId: string, taskId: string): Promise<boolean> {
      // A runtime that never holds background work has no task to stop.
      const { runtime } = dependencies.resolveProvider(providerName);
      return Boolean(await runtime.stopBackgroundTask?.(sessionId, taskId));
    },

    async steer(providerName: LLMProvider, sessionId: string, command: string, options: { messageId: string; images?: unknown; files?: unknown; answeredQuestions?: unknown }): Promise<boolean> {
      // A runtime that cannot write into a running turn has nothing to steer.
      const { runtime } = dependencies.resolveProvider(providerName);
      return Boolean(await runtime.steer?.(sessionId, command, options));
    },

    /**
     * Answers a side question on the provider's own session (upstream
     * #1673). Never rejects: a missing runtime, a thrown resolve and a
     * thrown call all come back as error outcomes, which is what the
     * side-questions service settles the question with.
     */
    async askSideQuestion(
      providerName: LLMProvider,
      request: SideQuestionRequest,
      sink: SideQuestionSink,
    ): Promise<SideQuestionOutcome> {
      try {
        const provider = dependencies.resolveProvider(providerName);

        if (provider.runtime.askSideQuestion) {
          return await provider.runtime.askSideQuestion(request, sink, createRuntimeContext(provider));
        }

        // No runtime support: name it and stop, instead of guessing at an answer.
        return { status: 'error', error: `Provider "${providerName}" has no side questions.`, answer: '' };
      } catch (error) {
        return { status: 'error', error: errorMessage(error), answer: '' };
      }
    },

    isBackgroundWorkPending,

    hasBackgroundWork(sessionId: string): boolean {
      return isBackgroundWorkPending(sessionId) || dependencies.listProviders().some((provider) =>
        (provider.runtime.listBackgroundWork?.() ?? []).some((entry) => entry.sessionId === sessionId));
    },

    resolveToolApproval(requestId: string, decision: ProviderPermissionDecision): void {
      for (const provider of dependencies.listProviders()) {
        provider.runtime.permissions?.resolve(requestId, decision);
      }
    },

    /**
     * Resolves a pending tool approval with a structured receipt.
     *
     * Providers that expose `permissions.resolveWithReceipt` handle atomic
     * locking, expiry reporting, and optional approval-note delivery directly.
     * Providers without it fall back to `resolve` only when `requireNote` is
     * not set (refusing `requireNote: true` so a note is never dropped silently).
     */
    async resolveToolApprovalWithReceipt(
      requestId: string,
      decision: ProviderPermissionDecision,
    ): Promise<PermissionDecisionReceipt> {
      const providers = dependencies.listProviders();
      for (const provider of providers) {
        if (!provider.runtime.permissions?.resolveWithReceipt) continue;
        const receipt = await provider.runtime.permissions.resolveWithReceipt(requestId, decision);
        if (receipt !== null) {
          return receipt;
        }
      }

      if (decision.requireNote || (typeof decision.note === 'string' && decision.note.trim().length > 0)) {
        return permissionDecisionReceipt(
          { requestId, sessionId: null, provider: null, status: 'not_found' },
          {
            noteStage: 'failed',
            code: 'APPROVAL_NOT_FOUND',
            error: 'No active approval request supporting notes was found for this requestId.',
          },
        );
      }

      return permissionDecisionReceipt(
        { requestId, sessionId: null, provider: null, status: 'not_found' },
        {
          code: 'APPROVAL_NOT_FOUND',
          error: 'No active approval request was found for this requestId.',
        },
      );
    },

    getPendingApprovalsForSession(sessionId: string): unknown[] {
      return dependencies.listProviders().flatMap(
        (provider) => provider.runtime.permissions?.listPending(sessionId) ?? [],
      );
    },

    getApprovalNoteStatusesForSession(sessionId: string): ApprovalNoteStatus[] {
      return dependencies.listProviders().flatMap(
        (provider) => provider.runtime.permissions?.listApprovalNoteStatuses?.(sessionId) ?? [],
      );
    },

    backgroundWorkQueuesInput(providerName: LLMProvider, sessionId: string): boolean {
      return dependencies.resolveProvider(providerName).runtime.backgroundTasks?.queuesInput?.(sessionId) ?? true;
    },

    canInterruptBackgroundWork(sessionId: string): boolean {
      return dependencies.listProviders()
        .every((provider) => provider.runtime.backgroundTasks?.canInterrupt?.(sessionId) !== false);
    },

    getBackgroundTasksForSession(sessionId: string): ActiveBackgroundTask[] {
      return dependencies.listProviders().flatMap(
        (provider) => provider.runtime.backgroundTasks?.list(sessionId) ?? [],
      );
    },
  };
}

export const providerRuntimeService = createProviderRuntimeService();
