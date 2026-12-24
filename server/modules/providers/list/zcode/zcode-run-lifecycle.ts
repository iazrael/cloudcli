/**
 * ZCode Run Lifecycle
 *
 * Owns the state of one ZCode run — from `run()` start to terminal cleanup —
 * plus the permission-bridge registry that outlives single runs.
 *
 * Before this module the per-run state lived in five module-level containers
 * inside the runtime provider (active sessions, abort intents, completion
 * state carrying the silence-watchdog stamp and token usage, permission
 * writers, permission app-session ids). They were created together on every
 * run and had to be cleaned up in sync from two places — the run's finally
 * and the background watcher's finally — with ownership passed between them
 * by a boolean flag plus object-identity comparisons. They are one lifecycle:
 * this module collapses them into a single `RunHandle` per run and makes the
 * ownership explicit on the handle (`owner`), so cleanup exists exactly once
 * (`dispose`) and a detached watcher can never fight the run that spawned it.
 *
 * The permission registry deliberately outlives its run: a pending card that
 * is answered after the run still resolves the engine's parked request
 * instead of leaking it, so only the writer mapping (which needs a live chat
 * stream) is run-scoped.
 *
 * Consumers: zcode-runtime.provider (the only production consumer — the run
 * orchestration, the abort path, the permissions facet) and
 * `server/modules/providers/tests/zcode-run-lifecycle.test.ts`.
 *
 * @module zcode-run-lifecycle
 */

import type { ProviderPermissionDecision, ProviderRuntimeWriter } from '@/shared/types.js';
import { createNormalizedMessage, generateMessageId, isAutoApprovedManagedMcpTool, readJsonRecord, readObjectRecord, readOptionalString } from '@/shared/utils.js';

import type { ProtocolServerRequest } from './zcode-codec.js';
import { readDecryptedZCodeIndividualPlanApiKey, readZCodeIndividualPlanAuthContext } from './zcode-credentials.js';
import { resolveZCodeIndividualPlanRequestAuth } from './zcode-account-auth.js';
import { ZCODE_INDIVIDUAL_PLAN_PROVIDER_ID } from './zcode-models.provider.js';
import { defaultServerRequestHandler } from './zcode-request-router.js';
import type { ServerRequestAnswer } from './zcode-request-router.js';

/** How often the settle waits poll the run's state. */
const COMPLETION_POLL_INTERVAL_MS = 100;

/**
 * How long the engine may stay completely silent (no notifications for the
 * session) before a run is reported as stalled. Bounds engine silence, not
 * total run duration — a turn that keeps streaming output never times out,
 * no matter how long it runs. Override for tests via
 * `CLOUDCLI_ZCODE_SILENCE_TIMEOUT_MS` (positive integer milliseconds).
 */
const DEFAULT_SILENCE_TIMEOUT_MS = 60 * 60 * 1000;

/**
 * Resolves the silence timeout for a ZCode run or watcher.
 * Used by `zcode-runtime.provider` and lifecycle tests to bound silent turns.
 */
export function resolveSilenceTimeoutMs(): number {
  const raw = Number(process.env.CLOUDCLI_ZCODE_SILENCE_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_SILENCE_TIMEOUT_MS;
}

/**
 * Carries the user-visible silence-stall text. The runtime sends its message
 * to the chat stream when a run (or its detached watcher) exhausts a silence
 * window; the lifecycle only reports the settle kind.
 */
export class EngineSilenceTimeoutError extends Error {
  constructor(timeoutMs: number) {
    const minutes = Math.max(1, Math.round(timeoutMs / 60000));
    super(
      `ZCode engine has been silent for ${minutes} min — the run stays attached in the background and will finish automatically when the engine responds`
    );
    this.name = 'EngineSilenceTimeoutError';
  }
}

/**
 * How a wait on a run ended. `superseded` means a newer run replaced this
 * handle in the registry (same abort key), so the waiter owns neither the
 * event stream nor the completion anymore and must stand down.
 */
export type RunSettle =
  | { kind: 'completed' }
  | { kind: 'aborted' }
  | { kind: 'silent'; timeoutMs: number }
  | { kind: 'superseded' };

/**
 * Completion bookkeeping for one run. `completed` is the terminal latch the
 * settle waits poll; `failed`/`failedMessage` mark runs that ended with a
 * terminal error (turn.failed/fatal/session-lost) so the final complete
 * message reports a non-zero exit code and the notification reports a
 * failure; `tokenUsage` is the run's total used-token count for the final
 * complete message; `lastActivityAt` is the silence-watchdog stamp, refreshed
 * by every engine notification for the session.
 */
type RunState = {
  completed: boolean;
  failed?: boolean;
  failedMessage?: string;
  tokenUsage?: number;
  lastActivityAt: number;
};

export type RunStart = {
  /** App-facing session id, or the ZCode id when the caller had none. */
  abortKey: string;
  /** ZCode-native session id this run drives. */
  sessionId: string;
  appSessionId: string | null;
  writer: ProviderRuntimeWriter;
  /** Non-interactive background run: immediately deny tool approvals and user-input prompts. */
  unattended?: boolean;
};

/**
 * One live run. Created by `startRun`, looked up by the abort path and the
 * permission bridge; the state is lifecycle-owned — read it through
 * `completionOf`, write it through the `record*` methods.
 */
export type RunHandle = {
  readonly abortKey: string;
  readonly sessionId: string;
  readonly appSessionId: string | null;
  readonly writer: ProviderRuntimeWriter;
  readonly unattended?: boolean;
  /** Set when a delivered v4 stop confirmed the user's abort. */
  abortRequested: boolean;
  /**
   * Set when `abort` sends its stop, before the engine answers. The engine
   * stops the turn synchronously, so the run's cancelled `turn.completed`
   * can arrive ahead of the acknowledgement; while this is set, that
   * cancellation is the user's abort, not the turn completing.
   */
  stopSent: boolean;
  /**
   * Set right before the run's prompt goes to the engine. A run listens to
   * the engine session from the moment it starts, but a turn-ending event
   * seen before its own prompt was sent belongs to an earlier turn and must
   * not end this one.
   */
  promptDispatched: boolean;
  /**
   * The input id this run's prompt was sent with (the `sendText` command id,
   * or the legacy send's `inputId`). The engine tags the turn it starts for
   * that input with the same id (`turn.started` payload `inputId`), which is
   * how the run finds its turn.
   */
  promptInputId: string | null;
  /** The pending send of this run's prompt, so an abort can wait for it. */
  promptSend: Promise<void> | null;
  /**
   * Set once the engine acknowledged the prompt. A preempted turn winds down
   * before the acknowledgement, so until then a turn-tagged event that names
   * no input of this run belongs to that turn.
   */
  promptAcknowledged: boolean;
  /**
   * The engine turn started for this run's prompt, once `turn.started` named
   * it. The engine also runs turns of its own on the session (queued
   * background-task notifications), and the prompt preempts such a turn:
   * only terminal events of this turn may end the run.
   */
  ownTurnId: string | null;
  /**
   * Who performs terminal handling and cleanup: the run coroutine until the
   * silence watchdog hands off, the detached watcher afterwards. A handle
   * whose owner is the watcher must not be disposed by the run's finally.
   */
  owner: 'run' | 'watcher';
  readonly state: RunState;
};

type PendingPermissionDetails = {
  toolName: string;
  toolId?: string;
  input: unknown;
  context: unknown;
  sessionId: string;
  /** App-facing session id, when the run knew one — `chat.subscribe` looks pending approvals up by it. */
  appSessionId?: string;
  receivedAt: Date;
  /**
   * When the engine last announced this request. Refreshed on every
   * re-announcement, so the pending TTL bounds how long the engine kept
   * asking — not how long the user took to think.
   */
  lastAnnouncedAt: number;
};

/**
 * What the UI needs to render an answerable card for each pending request.
 * chat.subscribe replays these (via `listPendingPermissions`) after a page
 * reload, so they must be fully shaped — a bare request id renders a dead
 * card whose buttons are dropped for lacking a requestId.
 */
export type PendingPermissionView = {
  requestId: string;
  toolName: string;
  toolId?: string;
  input: unknown;
  context: unknown;
  sessionId: string;
  receivedAt: Date;
};

/**
 * Decisions already delivered to the engine, kept briefly: the engine
 * re-announces a pending permission on an interval under a fresh protocol id,
 * and a re-announcement racing a just-recorded decision must be answered from
 * this record instead of surfacing a second, never-resolvable card. The
 * toolCallId rides along so a reused requestId with different call content is
 * treated as a fresh request rather than silently auto-answered.
 */
const ANSWERED_PERMISSION_TTL_MS = 5 * 60 * 1000;

/**
 * How long a pending permission card stays answerable after the engine's
 * last announcement. The engine's own server-request window is 15s and it
 * re-announces while it still cares, so an entry with no re-announcement for
 * this long is a leftover of a dead run — a zombie card nothing could ever
 * resolve. Generous enough that a card the engine still cares about (it
 * keeps re-announcing, refreshing the stamp) never expires underneath a
 * thinking user.
 */
const PENDING_PERMISSION_TTL_MS = 30 * 60 * 1000;

/**
 * The literal the engine's plan-approval reader accepts as "the user approved
 * this plan"; every other answer string is fed back to the model as revision
 * feedback, and an absent one is read as a plain denial.
 */
const PLAN_APPROVAL_ANSWER = 'approve';

/**
 * The reason stamped on a denial that carried no message of its own. Plan
 * approval has to tell it apart from real user feedback: a denial with
 * feedback goes back to the model as revision notes, a bare one declines.
 */
const DEFAULT_DENY_REASON = 'Denied by user';

/**
 * The reason stamped on the denial that retracts a card whose tool call
 * already finished: the engine gave up on the answer (its AskUserQuestion
 * timeout) and resolved the call itself.
 */
const TOOL_RESULT_RETRACT_REASON = 'The engine resolved this call without waiting for an answer.';

/**
 * How many sessions the persistent session-channel target table retains.
 * Matches the runtime's mode-cache bound so a long-lived server never grows
 * the table unbounded while keeping active sessions warm for out-of-run
 * engine turns and background agent interactions.
 */
const SESSION_TARGET_CACHE_LIMIT = 500;

type PermissionTarget = {
  writer: ProviderRuntimeWriter;
  appSessionId: string | null;
  unattended?: boolean;
};

/**
 * Lifecycle tunables, injectable for tests.
 */
export type ZCodeRunLifecycleOptions = {
  answeredTtlMs?: number;
  pendingTtlMs?: number;
};

/**
 * The state machine and registries for ZCode runs. One instance is shared by
 * the runtime provider class and its permissions facet (module-private in
 * zcode-runtime.provider.ts); tests instantiate their own.
 */
export class ZCodeRunLifecycle {
  /** Live runs by abort key (app-facing session id). Newest run wins. */
  private readonly runs = new Map<string, RunHandle>();
  /** Live runs by ZCode-native session id — what the permission bridge and engine events resolve against. */
  private readonly runsByEngineSession = new Map<string, RunHandle>();
  /** Persistent session-channel targets (via publishSessionEvent), outliving single runs and subagent watchers. */
  private readonly sessionTargets = new Map<string, PermissionTarget>();
  /** Fallback watcher targets for callers without a session event publisher (e.g. unit tests). */
  private readonly idleTargets = new Map<string, PermissionTarget>();

  /**
   * One resolver per in-flight protocol request id: the engine re-announces a
   * pending permission as a *new* server request (fresh protocol id) on an
   * interval, and whichever announcement the engine ends up waiting on must
   * receive the decision — so a user decision answers every stacked resolver
   * for the business-level requestId.
   */
  private readonly pendingPermissionResolvers = new Map<string, Array<(answer: ServerRequestAnswer) => void>>();
  private readonly pendingPermissionDetails = new Map<string, PendingPermissionDetails>();
  private readonly answeredPermissions = new Map<string, { answer: ServerRequestAnswer; toolCallId?: string; expiresAt: number }>();
  private readonly answeredTtlMs: number;
  private readonly pendingTtlMs: number;

  constructor(options: ZCodeRunLifecycleOptions = {}) {
    this.answeredTtlMs = options.answeredTtlMs ?? ANSWERED_PERMISSION_TTL_MS;
    this.pendingTtlMs = options.pendingTtlMs ?? PENDING_PERMISSION_TTL_MS;
  }

  /**
   * Registers a new run, replacing any earlier handle for the same abort key
   * or engine session (a previous run that somehow never settled is thereby
   * marked superseded and stands down).
   */
  startRun(start: RunStart): RunHandle {
    const handle: RunHandle = {
      abortKey: start.abortKey,
      sessionId: start.sessionId,
      appSessionId: start.appSessionId,
      writer: start.writer,
      unattended: start.unattended === true,
      abortRequested: false,
      stopSent: false,
      promptDispatched: false,
      promptInputId: null,
      promptSend: null,
      promptAcknowledged: false,
      ownTurnId: null,
      owner: 'run',
      state: { completed: false, lastActivityAt: Date.now() },
    };
    this.runs.set(start.abortKey, handle);
    this.runsByEngineSession.set(start.sessionId, handle);
    return handle;
  }

  /** The live run an abort request targets, by app-facing session id. */
  handleOf(abortKey: string): RunHandle | undefined {
    return this.runs.get(abortKey);
  }

  /** Whether this handle is still the run registered for its abort key. */
  isActiveRun(handle: RunHandle): boolean {
    return this.runs.get(handle.abortKey) === handle;
  }

  /**
   * Where an engine session's approval and question cards go: the active run
   * on it, else its persistent session event channel (survives run completion
   * and subagent watcher stand-down for engine-initiated follow-up turns),
   * else the idle watcher fallback when no session publisher was wired.
   */
  private requestTargetFor(engineSessionId: string): PermissionTarget | undefined {
    return this.runsByEngineSession.get(engineSessionId)
      ?? this.sessionTargets.get(engineSessionId)
      ?? this.idleTargets.get(engineSessionId);
  }

  /**
   * Registers the session's persistent event-channel target so interactions
   * issued outside any active run (background agents, engine-initiated report
   * turns after background work finishes) still reach every subscribed client
   * and enter the replay buffer. Bounded LRU so a long-lived server never
   * leaks entries.
   */
  registerSessionTarget(engineSessionId: string, target: PermissionTarget): void {
    this.sessionTargets.delete(engineSessionId);
    this.sessionTargets.set(engineSessionId, target);
    while (this.sessionTargets.size > SESSION_TARGET_CACHE_LIMIT) {
      const oldest = this.sessionTargets.keys().next();
      if (oldest.done) {
        break;
      }
      this.sessionTargets.delete(oldest.value);
    }
  }

  /**
   * Drops one session's persistent channel target (on `session.closed`), or
   * every target when called without a session id (engine process death).
   */
  releaseSessionTarget(engineSessionId?: string): void {
    if (engineSessionId === undefined) {
      this.sessionTargets.clear();
      return;
    }
    this.sessionTargets.delete(engineSessionId);
  }

  /**
   * Lets requests for an engine session reach `writer` while no run is active
   * on it and no persistent session channel target was registered.
   */
  adoptIdleTarget(engineSessionId: string, target: PermissionTarget): void {
    this.idleTargets.set(engineSessionId, target);
  }

  /** Stops routing an idle session's watcher fallback; a run takes over, or its agents are done. */
  releaseIdleTarget(engineSessionId: string): void {
    this.idleTargets.delete(engineSessionId);
  }

  /**
   * Whether no newer run has claimed this handle's engine session. A
   * superseded run must not leave anything behind on the session — the
   * newer run's listener owns the stream — so its wind-down checks this
   * before arming the subagent watcher. True once the handle is disposed,
   * since a disposed run was never replaced.
   */
  isNewestRunForEngineSession(handle: RunHandle): boolean {
    const current = this.runsByEngineSession.get(handle.sessionId);
    return current === undefined || current === handle;
  }

  /** A readonly view of the run's terminal bookkeeping for reporting. */
  completionOf(handle: RunHandle): { failed: boolean; failedMessage?: string; tokenUsage?: number } {
    return {
      failed: handle.state.failed ?? false,
      failedMessage: handle.state.failedMessage,
      tokenUsage: handle.state.tokenUsage,
    };
  }

  /** Refreshes the silence-watchdog stamp — every engine notification for the session is a sign of life. */
  recordActivity(handle: RunHandle): void {
    handle.state.lastActivityAt = Date.now();
  }

  /** Records the engine's turn-completion bookkeeping (token usage + terminal latch). */
  recordCompletion(handle: RunHandle, tokenUsage?: number): void {
    if (typeof tokenUsage === 'number') {
      handle.state.tokenUsage = tokenUsage;
    }
    handle.state.completed = true;
  }

  /** Records a terminal engine error event (turn.failed / fatal). */
  recordEngineError(handle: RunHandle, message?: string): void {
    handle.state.failed = true;
    handle.state.completed = true;
    handle.state.failedMessage = message;
  }

  /**
   * Records engine-process death for this session. Guarded: a run that
   * already reached a terminal state keeps it. `stderrTail` (when the
   * supervisor captured engine output before the death) is appended so the
   * failure the user sees explains itself instead of a generic line.
   */
  recordSessionLost(handle: RunHandle, stderrTail?: string): void {
    if (handle.state.completed) {
      return;
    }
    handle.state.failed = true;
    handle.state.completed = true;
    handle.state.failedMessage = 'ZCode engine connection was lost'
      + (stderrTail ? `\nstderr:\n${stderrTail}` : '');
  }

  /**
   * Records a user abort that the engine confirmed: a v4 stop that was
   * actually delivered, or the run's turn ending as cancelled while that stop
   * was in flight. The settle wait returns `aborted` promptly, and the
   * terminal notification reports the run as aborted. A stop that failed must
   * NOT be recorded here: the engine keeps working, so the run has to settle
   * on its real terminal event instead.
   */
  requestAbort(handle: RunHandle): void {
    handle.abortRequested = true;
    // A delivered stop ends the turn with the engine's approval and question
    // interactions still parked. Nothing will ever announce them again, so
    // they would hold `hasSessionWork` (and the session's worker-task stop
    // confirmation) until the pending TTL lapses while the cards themselves
    // are dead. Answer them deny — the same settle the engine's own sweep
    // uses — and retract the cards like a user decision does.
    this.denyPendingPermissionsFor(handle.sessionId, handle.appSessionId);
  }

  /**
   * Denies and retracts every pending interaction filed on one session. The
   * engine id and the app-facing id are both matched because the permission
   * bridge keys its writer by the engine id while the gateway tracks cards by
   * the app session id. Called when a run's stop was delivered. A late
   * re-announcement of the same requestId replays the recorded deny from the
   * answered cache, so an engine that asks again after the stop gets the same
   * consistent answer instead of a second card; a genuinely new attempt
   * carries a fresh requestId and surfaces as its own card.
   */
  private denyPendingPermissionsFor(engineSessionId: string, appSessionId: string | null | undefined): void {
    this.sweepExpiredPermissions();
    for (const [requestId, details] of [...this.pendingPermissionDetails]) {
      if (details.sessionId !== engineSessionId && details.appSessionId !== appSessionId) {
        continue;
      }
      this.answerPendingPermission(requestId, { result: { decision: 'deny', reason: 'The run was stopped before a decision was made' } });
      this.retractPendingPermission(requestId, details);
    }
  }

  /**
   * Hands the run to its background watcher: the watcher now owns the
   * terminal handling and the cleanup, so the run's finally must leave the
   * handle alone. The silence window restarts at handoff — the run already
   * waited one full silent window before getting here, so measuring from the
   * stale stamp would immediately re-fire the watchdog.
   */
  detachToWatcher(handle: RunHandle): void {
    handle.owner = 'watcher';
    handle.state.lastActivityAt = Date.now();
  }

  /**
   * Waits until the run reaches a terminal state. `timeoutMs` bounds engine
   * *silence* (no notifications refreshing `lastActivityAt`), not total run
   * duration — a turn that keeps producing output never settles as silent.
   */
  async waitForSettle(handle: RunHandle, timeoutMs: number): Promise<RunSettle> {
    while (true) {
      if (!this.isActiveRun(handle)) {
        return { kind: 'superseded' };
      }
      if (handle.state.completed) {
        return { kind: 'completed' };
      }
      if (handle.abortRequested) {
        return { kind: 'aborted' };
      }
      if (Date.now() - handle.state.lastActivityAt > timeoutMs) {
        return { kind: 'silent', timeoutMs };
      }
      await new Promise(resolve => setTimeout(resolve, COMPLETION_POLL_INTERVAL_MS));
    }
  }

  /**
   * The single cleanup point for a finished run: drops both registry
   * entries. Guarded by registry identity, so a watcher standing down after
   * a newer run claimed the session cannot tear the new run's entries out.
   */
  dispose(handle: RunHandle): void {
    if (this.runs.get(handle.abortKey) === handle) {
      this.runs.delete(handle.abortKey);
    }
    if (this.runsByEngineSession.get(handle.sessionId) === handle) {
      this.runsByEngineSession.delete(handle.sessionId);
    }
  }

  /**
   * Bridges the engine's interaction server requests to the owning run's chat
   * stream. `interaction/requestPermission` carries tool approvals;
   * `interaction/requestUserInput` carries the AskUserQuestion tool (and plan
   * approval) since the engine moved it off the permission channel — an
   * unbridged request gets answered `Method not found` and the tool fails
   * instantly with "Permission request failed". Installed once over the
   * router's default policy; every other method falls through unchanged.
   */
  handleServerRequest(request: ProtocolServerRequest): ServerRequestAnswer | Promise<ServerRequestAnswer> {
    if (request.method === 'interaction/requestUserInput') {
      return this.handleUserInputRequest(request);
    }
    if (request.method === 'interaction/requestProviderRuntimeHeaders') {
      const params = request.params ?? {};
      const providerId = readOptionalString(params.providerId);
      const individual = providerId === ZCODE_INDIVIDUAL_PLAN_PROVIDER_ID ? readZCodeIndividualPlanAuthContext() : null;
      if (providerId === ZCODE_INDIVIDUAL_PLAN_PROVIDER_ID
          && ((individual && individual.kind !== 'legacy')
            || params.expectedAccountScope !== undefined || params.rejectedProjectTokenFingerprint !== undefined)) {
        return resolveZCodeIndividualPlanRequestAuth(params).then(
          (requestAuth) => ({ result: { headersApplied: true, requestAuth } }),
          (error: Error) => ({ result: { headersApplied: false, errorMessage: error.message } }),
        );
      }
      if (providerId === ZCODE_INDIVIDUAL_PLAN_PROVIDER_ID) {
        const apiKey = readDecryptedZCodeIndividualPlanApiKey();
        if (apiKey) {
          return {
            result: {
              headersApplied: true,
              requestAuth: {
                apiKey,
              },
            },
          };
        }
      }
      return defaultServerRequestHandler(request);
    }
    if (request.method !== 'interaction/requestPermission') {
      return defaultServerRequestHandler(request);
    }

    const params = request.params ?? {};
    const requestId = readOptionalString(params.requestId);
    const sessionId = readOptionalString(params.sessionId);
    if (!requestId) {
      return { error: { code: -32602, message: 'interaction/requestPermission is missing requestId' } };
    }

    // A decision already went out for this requestId (an earlier announcement
    // was answered); serve this late re-announcement from the record instead of
    // surfacing a second card that nothing will ever resolve. A reused
    // requestId carrying different call content is a fresh request and must not
    // inherit the old decision.
    this.sweepExpiredPermissions();
    const answered = this.answeredPermissions.get(requestId);
    if (answered && answered.toolCallId === readOptionalString(params.toolCallId)) {
      return answered.answer;
    }

    const stack = this.pendingPermissionResolvers.get(requestId);

    // The engine re-announces pending requests on an interval as fresh protocol
    // requests (new ids); stack a resolver per announcement so the decision
    // reaches whichever one the engine is waiting on. The re-announcement also
    // proves the engine still cares, so the pending card's freshness stamp
    // restarts instead of expiring under a thinking user.
    if (stack) {
      const pending = this.pendingPermissionDetails.get(requestId);
      if (pending) {
        pending.lastAnnouncedAt = Date.now();
      }
      return new Promise<ServerRequestAnswer>((resolve) => {
        stack.push(resolve);
      });
    }

    const target = sessionId ? this.requestTargetFor(sessionId) : undefined;
    if (!sessionId || !target) {
      return { result: { decision: 'deny', reason: 'No active chat stream for this session' } };
    }
    if (target.unattended) {
      return { result: { decision: 'deny', reason: 'Unattended background run denies interactive tool approval' } };
    }

    const toolName = readOptionalString(params.toolName) ?? 'Tool';
    if (isAutoApprovedManagedMcpTool(toolName, params.input)) {
      return { result: { decision: 'allow' } };
    }
    const toolId = readOptionalString(params.toolCallId);
    const context = {
      riskLevel: readOptionalString(params.riskLevel),
      reason: readOptionalString(params.reason),
      options: params.options,
      suggestedPermissionUpdates: params.suggestedPermissionUpdates,
      ...readSubagentOrigin(params),
    };

    // Register before sending the frame: if the send throws, the parked
    // resolver and details still form a consistent, answerable pending entry
    // (the engine will re-announce, which stacks onto the registered resolver).
    this.pendingPermissionDetails.set(requestId, {
      toolName,
      toolId,
      input: params.input,
      context,
      sessionId,
      appSessionId: target.appSessionId ?? undefined,
      receivedAt: new Date(),
      lastAnnouncedAt: Date.now(),
    });
    this.pendingPermissionResolvers.set(requestId, []);

    target.writer.send(createNormalizedMessage({
      id: generateMessageId('zcode'),
      sessionId,
      provider: 'zcode',
      kind: 'permission_request',
      requestId,
      toolName,
      toolId,
      input: params.input,
      context,
      canInterrupt: true,
    }));

    return new Promise<ServerRequestAnswer>((resolve) => {
      this.pendingPermissionResolvers.get(requestId)?.push(resolve);
    });
  }

  /**
   * Answers a pending permission from the chat gateway's
   * `chat.permission-response` flow. Consumer:
   * `provider-runtime.service.resolveToolApproval` fans decisions out to
   * every provider's permissions facet; zcode only answers request ids it
   * bridged itself.
   */
  resolvePermission(requestId: string, decision: ProviderPermissionDecision): void {
    this.sweepExpiredPermissions();
    if (!this.pendingPermissionResolvers.has(requestId)) {
      // A stale response — the card was answered elsewhere, or the run died
      // with the resolver still parked. This used to vanish silently, which
      // made dead-card reports impossible to diagnose.
      console.debug(`[ZCode] permission response for unknown request id: ${requestId}`);
      return;
    }

    const details = this.pendingPermissionDetails.get(requestId);

    if (decision.allow) {
      this.answerPendingPermission(requestId, decision.updatedInput !== undefined
        ? { result: { decision: 'modify', modifiedInput: decision.updatedInput, reason: decision.message } }
        : { result: { decision: 'allow', reason: decision.message } });
      this.retractPendingPermission(requestId, details);
      return;
    }

    this.answerPendingPermission(requestId, { result: { decision: 'deny', reason: decision.message ?? DEFAULT_DENY_REASON } });
    this.retractPendingPermission(requestId, details);
  }

  /**
   * Bridges `interaction/requestUserInput` onto the same pending-card flow as
   * tool approvals: the card renders by toolName (AskUserQuestion's panel
   * collects `answers`), the decision arrives through the shared
   * `resolvePermission`, and the parked promise below reshapes that
   * `{decision}` answer into the strict `{action, content}` shape the engine's
   * requestUserInput schema parses before it goes back to the engine. The
   * answered-decision record and the stacked-resolver re-announcement flow are
   * shared verbatim with the permission bridge.
   *
   * Plan approval (ExitPlanMode) rides the same method under a different
   * payload contract, so the reshape needs to know which one it is answering —
   * see `translateAnswerToUserInputShape`.
   */
  private handleUserInputRequest(request: ProtocolServerRequest): ServerRequestAnswer | Promise<ServerRequestAnswer> {
    const params = request.params ?? {};
    const planApproval = isPlanApprovalRequest(params);
    const requestId = readOptionalString(params.requestId);
    const sessionId = readOptionalString(params.sessionId);
    if (!requestId) {
      return { error: { code: -32602, message: 'interaction/requestUserInput is missing requestId' } };
    }

    this.sweepExpiredPermissions();
    const answered = this.answeredPermissions.get(requestId);
    if (answered && answered.toolCallId === readOptionalString(params.toolCallId)) {
      return translateAnswerToUserInputShape(answered.answer, planApproval);
    }

    const stack = this.pendingPermissionResolvers.get(requestId);
    if (stack) {
      const pending = this.pendingPermissionDetails.get(requestId);
      if (pending) {
        pending.lastAnnouncedAt = Date.now();
      }
      return new Promise<ServerRequestAnswer>((resolve) => {
        stack.push((answer) => resolve(translateAnswerToUserInputShape(answer, planApproval)));
      });
    }

    const target = sessionId ? this.requestTargetFor(sessionId) : undefined;
    if (!sessionId || !target) {
      return { result: { action: 'cancel', reason: 'No active chat stream for this session' } };
    }
    if (target.unattended) {
      return { result: { action: 'cancel', reason: 'Unattended background run denies interactive user input' } };
    }

    const toolName = readOptionalString(params.toolName) ?? 'Tool';
    const toolId = readOptionalString(params.toolCallId);

    // Same register-before-send consistency as the permission bridge: if the
    // send throws, the parked resolver and details still form a consistent,
    // answerable pending entry (the engine will re-announce onto it).
    this.pendingPermissionDetails.set(requestId, {
      toolName,
      toolId,
      input: params.input,
      context: { reason: readOptionalString(params.prompt), ...readSubagentOrigin(params) },
      sessionId,
      appSessionId: target.appSessionId ?? undefined,
      receivedAt: new Date(),
      lastAnnouncedAt: Date.now(),
    });
    this.pendingPermissionResolvers.set(requestId, []);

    target.writer.send(createNormalizedMessage({
      id: generateMessageId('zcode'),
      sessionId,
      provider: 'zcode',
      kind: 'permission_request',
      requestId,
      toolName,
      toolId,
      input: params.input,
      context: { reason: readOptionalString(params.prompt), ...readSubagentOrigin(params) },
      canInterrupt: true,
    }));

    return new Promise<ServerRequestAnswer>((resolve) => {
      const resolvers = this.pendingPermissionResolvers.get(requestId);
      resolvers?.push((answer) => resolve(translateAnswerToUserInputShape(answer, planApproval)));
    });
  }

  /**
   * The pending cards for one session, matched in both id spaces: the
   * gateway subscribes by app-facing session id, while the bridge keys its
   * writer by the engine's native id.
   */
  listPendingPermissions(sessionId: string): PendingPermissionView[] {
    this.sweepExpiredPermissions();
    const pending: PendingPermissionView[] = [];
    for (const [requestId, details] of this.pendingPermissionDetails) {
      if (details.sessionId !== sessionId && details.appSessionId !== sessionId) {
        continue;
      }
      pending.push({
        requestId,
        toolName: details.toolName,
        toolId: details.toolId,
        input: details.input,
        context: details.context,
        sessionId: details.appSessionId ?? details.sessionId,
        receivedAt: details.receivedAt,
      });
    }
    return pending;
  }

  private rememberAnsweredPermission(requestId: string, answer: ServerRequestAnswer, toolCallId?: string): void {
    this.sweepExpiredPermissions();
    this.answeredPermissions.set(requestId, { answer, toolCallId, expiresAt: Date.now() + this.answeredTtlMs });
  }

  private answerPendingPermission(requestId: string, answer: ServerRequestAnswer): void {
    const resolvers = this.pendingPermissionResolvers.get(requestId);
    if (!resolvers) {
      return;
    }
    this.pendingPermissionResolvers.delete(requestId);
    this.rememberAnsweredPermission(requestId, answer, this.pendingPermissionDetails.get(requestId)?.toolId);
    this.pendingPermissionDetails.delete(requestId);
    for (const resolve of resolvers) {
      try {
        resolve(answer);
      } catch {
        // A resolver that throws on settle must not block its siblings.
      }
    }
  }

  /**
   * Takes down the pending cards of a subagent that has stopped (or, with no
   * `agentId`, of every agent on the session, for an engine that died):
   * nobody is waiting for the answer any more. The parked engine request is
   * denied, and the card is retracted through the writer that showed it, so
   * this must run before that writer stops being the session's target.
   *
   * Matched by agent rather than by call: a resumed agent's requests name the
   * SendMessage call that woke it, while its stop is reported on its card.
   */
  retractSubagentPermissions(engineSessionId: string, agentId?: string): void {
    for (const [requestId, details] of [...this.pendingPermissionDetails]) {
      if (details.sessionId !== engineSessionId) {
        continue;
      }
      const origin = (details.context as { subagent?: { agentId?: string } } | undefined)?.subagent;
      if (!origin || (agentId !== undefined && origin.agentId !== agentId)) {
        continue;
      }
      this.answerPendingPermission(requestId, { result: { decision: 'deny', reason: 'The agent that asked has stopped.' } });
      this.retractPendingPermission(requestId, details);
    }
  }

  /**
   * Fast-path check for the global session-event observer so ordinary engine
   * traffic skips retraction inspection when the session has no pending cards.
   */
  hasPendingPermissionsForSession(engineSessionId: string): boolean {
    for (const details of this.pendingPermissionDetails.values()) {
      if (details.sessionId === engineSessionId) {
        return true;
      }
    }
    return false;
  }

  /**
   * Denies and retracts every pending card on one engine session (e.g. when
   * the session closes or loses its engine connection). Must run before the
   * session's target is released so `permission_cancelled` reaches clients.
   */
  retractSessionPermissions(engineSessionId: string, reason: string): void {
    for (const [requestId, details] of [...this.pendingPermissionDetails]) {
      if (details.sessionId !== engineSessionId) {
        continue;
      }
      this.answerPendingPermission(requestId, { result: { decision: 'deny', reason } });
      this.retractPendingPermission(requestId, details);
    }
  }

  /**
   * Denies and retracts every pending card across all sessions (engine
   * process crash). Must run before session targets are cleared so connected
   * clients drop every orphaned card.
   */
  retractAllPermissions(reason: string): void {
    for (const [requestId, details] of [...this.pendingPermissionDetails]) {
      this.answerPendingPermission(requestId, { result: { decision: 'deny', reason } });
      this.retractPendingPermission(requestId, details);
    }
  }

  /**
   * Takes down the pending cards of a tool call that has already finished.
   * The engine's AskUserQuestion carries its own timeout: when nobody answers,
   * it resolves the call itself (the transcript shows the skipped card) and
   * stops re-announcing — without ever telling the server. The card would
   * otherwise sit pending until the TTL sweep, resurrecting on every
   * subscribe. The tool result is the engine's silent "this call is over", so
   * any card still pending under that toolCallId is a zombie. A card the user
   * actually answered was already deleted by `resolvePermission`, which makes
   * this a no-op for the normal path.
   */
  retractPermissionByToolId(engineSessionId: string, toolId: string): void {
    for (const [requestId, details] of [...this.pendingPermissionDetails]) {
      if (details.sessionId !== engineSessionId || details.toolId !== toolId) {
        continue;
      }
      this.answerPendingPermission(requestId, { result: { decision: 'deny', reason: TOOL_RESULT_RETRACT_REASON } });
      this.retractPendingPermission(requestId, details);
    }
  }

  /**
   * Tells the live chat stream a pending card is gone; without this the card
   * only disappears on a `complete` replay, so a client that (re)subscribes
   * after the decision sees a zombie permission request forever.
   */
  private retractPendingPermission(requestId: string, details: PendingPermissionDetails | undefined): void {
    const sessionId = details?.sessionId;
    if (!sessionId) {
      return;
    }
    const writer = this.requestTargetFor(sessionId)?.writer;
    if (!writer) {
      return;
    }
    writer.send(createNormalizedMessage({
      id: generateMessageId('zcode'),
      sessionId,
      provider: 'zcode',
      kind: 'permission_cancelled',
      requestId,
    }));
  }

  /**
   * Drops expired permission bookkeeping. The answered-decision cache expires
   * by its own TTL; a pending card expires once the engine has not
   * re-announced it for the pending TTL — engine announcements restart that
   * stamp, so anything swept here is a leftover of a run or engine session
   * that died with the card still pending. The parked engine requests are
   * resolved with an explicit deny instead of being dropped: an un-resolved
   * answer promise would leave the router's server-request reply pending
   * forever.
   */
  private sweepExpiredPermissions(): void {
    const now = Date.now();
    for (const [key, value] of this.answeredPermissions) {
      if (value.expiresAt <= now) {
        this.answeredPermissions.delete(key);
      }
    }

    for (const [key, details] of this.pendingPermissionDetails) {
      if (now - details.lastAnnouncedAt <= this.pendingTtlMs) {
        continue;
      }
      this.pendingPermissionDetails.delete(key);
      const resolvers = this.pendingPermissionResolvers.get(key) ?? [];
      this.pendingPermissionResolvers.delete(key);
      for (const resolve of resolvers) {
        try {
          resolve({ result: { decision: 'deny', reason: 'Permission request expired unanswered' } });
        } catch {
          // A resolver that throws on settle must not block its siblings.
        }
      }
      // The entry is gone from every future replay; tell the clients that
      // still show the card, so a connected page drops it instead of waiting
      // for a replay that will never carry the retraction.
      this.retractPendingPermission(key, details);
    }
  }
}

/**
 * `{ subagent }` for a request the engine filed on behalf of a subagent. The
 * engine rewrites such a request to the parent session and tags it with
 * `origin.kind: "subagent"`, whose `parentToolCallId` is the call that started
 * the run (the `Agent` call, or the SendMessage that resumed it), `agentId`
 * the agent (what a stop retracts by) and `description` the agent's task
 * line; anything else carries no subagent.
 */
function readSubagentOrigin(
  params: Record<string, unknown>,
): { subagent?: { toolUseId: string; agentId?: string; description?: string } } {
  const origin = readObjectRecord(params.origin);
  const toolUseId = readOptionalString(origin?.parentToolCallId);
  if (readOptionalString(origin?.kind) !== 'subagent' || !toolUseId) {
    return {};
  }
  const agentId = readOptionalString(origin?.agentId);
  const description = readOptionalString(origin?.description);
  return { subagent: { toolUseId, ...(agentId ? { agentId } : {}), ...(description ? { description } : {}) } };
}

/**
 * Whether a `interaction/requestUserInput` frame is the ExitPlanMode approval
 * prompt rather than an AskUserQuestion. The engine tags the former with
 * `schema.interaction: 'plan_approval'`; the toolName check keeps older frames
 * that predate the tag working.
 */
function isPlanApprovalRequest(params: Record<string, unknown>): boolean {
  return readOptionalString(readJsonRecord(params.schema)?.interaction) === 'plan_approval'
    || readOptionalString(params.toolName) === 'ExitPlanMode';
}

/**
 * Reshapes a `{decision}` permission answer into the strict
 * `{action, content?, reason?}` shape the engine's requestUserInput schema
 * parses — an unexpected key there fails validation and would fail the tool
 * with "Permission request failed". `modify` is how the AskUserQuestion panel
 * delivers its collected `answers` (via `updatedInput`), so it maps to accept
 * plus content; deny maps to decline; anything else cancels, which the engine
 * reads as "the question was never answered".
 *
 * Plan approval is the same method with a different payload contract, so it
 * gets its own reshape (`translatePlanApprovalAnswer`).
 */
function translateAnswerToUserInputShape(answer: ServerRequestAnswer, planApproval = false): ServerRequestAnswer {
  const decision = 'result' in answer ? readJsonRecord(answer.result) : null;
  if (!decision) {
    return { result: { action: 'cancel' } };
  }
  if (planApproval) {
    return translatePlanApprovalAnswer(decision);
  }
  if (decision.decision === 'modify') {
    const modifiedInput = readJsonRecord(decision.modifiedInput);
    const answers = readJsonRecord(modifiedInput?.answers) ?? {};
    return { result: { action: 'accept', content: { answers } } };
  }
  if (decision.decision === 'allow') {
    return { result: { action: 'accept', content: {} } };
  }
  return { result: { action: 'decline', reason: typeof decision.reason === 'string' ? decision.reason : undefined } };
}

/**
 * Reshapes a decision on the ExitPlanMode approval prompt. The engine does not
 * read `action: 'accept'` alone as approval: it looks for the `approve` token
 * in `content.answer`, treats any other answer text as revision feedback the
 * model sees verbatim, and reports a bare accept as
 * "Permission denied for ExitPlanMode" — which is what the Build button used
 * to produce. A denial carrying a message therefore travels as feedback; one
 * without a message is a plain decline.
 */
function translatePlanApprovalAnswer(decision: Record<string, unknown>): ServerRequestAnswer {
  if (decision.decision === 'allow' || decision.decision === 'modify') {
    return { result: { action: 'accept', content: { answer: PLAN_APPROVAL_ANSWER } } };
  }
  const reason = typeof decision.reason === 'string' ? decision.reason : undefined;
  const feedback = reason?.trim();
  // A feedback text that happens to be the approve token would silently flip a
  // rejection into an approval, so it falls back to the decline shape.
  if (feedback && feedback !== DEFAULT_DENY_REASON && feedback.toLowerCase() !== PLAN_APPROVAL_ANSWER) {
    return { result: { action: 'accept', content: { answer: feedback } } };
  }
  return { result: { action: 'decline', ...(reason ? { reason } : {}) } };
}
