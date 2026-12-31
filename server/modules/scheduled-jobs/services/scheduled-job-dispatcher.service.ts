import { isRetiredProvider, PROVIDER_RETIRED_MESSAGE } from '@/shared/index.js';
import { botsDb, projectsDb, scheduledJobsDb, sessionsDb } from '@/modules/database/index.js';
import type { ScheduledJobRow } from '@/modules/database/index.js';
import { isProjectForceDeleting } from '@/modules/projects/index.js';
import { providerModelsService, sessionsService } from '@/modules/providers/index.js';
import { readOptionalString, readScheduledOptions } from '@/shared/utils.js';
import type { LLMProvider } from '@/shared/types.js';
import { broadcastScheduledJobsChanged, chatRunRegistry, runDetachedChatTurn } from '@/modules/websocket/index.js';
import type { ProviderRuntimeGateway } from '@/modules/websocket/index.js';
import {
  scheduledJobsService,
  SCHEDULED_JOB_RUN_HISTORY_LIMIT,
} from '@/modules/scheduled-jobs/services/scheduled-jobs.service.js';
import { scheduledJobsSettingsService } from '@/modules/scheduled-jobs/services/scheduled-jobs-settings.service.js';

/**
 * Authorization outcome returned by the Bot lifecycle pre-run check (AC-3).
 */
export type ScheduledJobBotAuthorizationResult =
  | { allowed: true }
  | { allowed: false; reason: string };

/**
 * Single-flight lease held for one Bot while its scheduled occurrence rotates
 * and executes (AC-2 / AC-4).
 */
export type ScheduledJobBotRunLease = {
  readonly botId: string;
  readonly sessionId: string;
  readonly runToken: string;
  updateSessionId(sessionId: string): void;
  release(): void;
};

/**
 * Composition-root hook connecting `scheduled-jobs` with the Bots runtime
 * without static reverse imports:
 * - `verifyBotRunAllowed`: confirms the Bot and its project are still active (AC-3).
 * - `tryAcquireBotRun`: enforces per-`botId` single-flight locking (AC-2).
 * - `createBoundBotSession`: atomically initializes a fresh Bot-bound session and
 *   throws on any failure so a Bot job never degrades into a plain session (AC-4).
 */
export type ScheduledJobBotHook = {
  pollAgendaChecks?(runtime: ProviderRuntimeGateway): void;
  verifyBotRunAllowed(botId: string): ScheduledJobBotAuthorizationResult;
  tryAcquireBotRun(botId: string, sessionId: string): ScheduledJobBotRunLease | null;
  createBoundBotSession(input: {
    botId: string;
    job: ScheduledJobRow;
    previousSessionId: string | null;
    sessionName: string;
  }): { sessionId: string };
};

let scheduledJobBotHook: ScheduledJobBotHook | null = null;

/**
 * Registers (or clears with `null`) the Bot lifecycle & single-flight hook.
 * Wired by `server/index.ts` and isolated in unit tests.
 */
export function setScheduledJobBotHook(hook: ScheduledJobBotHook | null): void {
  scheduledJobBotHook = hook;
}

/**
 * How often due occurrences are looked for.
 *
 * A minute is the finest schedule the picker offers and the claim is indexed
 * on `(enabled, next_run_at)`, so the poll is one cheap query.
 */
const POLL_INTERVAL_MS = 30_000;

/**
 * Default deadline (ms) for an unanswered tool approval card raised during a
 * scheduled (unattended) run. Overridable via `CLOUDCLI_SCHEDULED_APPROVAL_TIMEOUT_MS`.
 */
const DEFAULT_UNATTENDED_APPROVAL_TIMEOUT_MS = 2 * 60 * 1000;

const DAY_MS = 24 * 60 * 60 * 1000;

let pollTimer: ReturnType<typeof setInterval> | null = null;
let claimInFlight = false;
/** Active background scheduled runs launched by the timer or manual trigger. */
const activeRunPromises = new Set<Promise<void>>();
/** Set by the server entrypoint; manual runs from the API use the same gateway. */
let runtimeGateway: ProviderRuntimeGateway | null = null;

function resolveUnattendedApprovalTimeoutMs(): number {
  const raw = Number(process.env.CLOUDCLI_SCHEDULED_APPROVAL_TIMEOUT_MS);
  return Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_UNATTENDED_APPROVAL_TIMEOUT_MS;
}

/**
 * Options for `initializeScheduledJobDispatcher`.
 */
export type InitializeScheduledJobDispatcherOptions = {
  /** Override the default 30s polling interval (ms), primarily for deterministic tests. */
  pollIntervalMs?: number;
};


/** A per-run session title that sorts naturally and says which job it belongs to. */
function buildRunSessionName(job: ScheduledJobRow, startedAt: Date): string {
  const stamp = startedAt.toISOString().slice(0, 16).replace('T', ' ');
  return `${job.name} · ${stamp}`;
}

/**
 * Pre-run authorization check executed before session rotation/creation and
 * again right before launching the provider runtime (AC-3):
 * - Confirms the job still exists and this specific `runId` is still `running`
 *   (not already marked `skipped` by Bot pause/archive, project archive, or
 *   manual disable).
 * - For recurring jobs (`run_at === null`), requires `job.enabled === 1`.
 * - For one-off jobs (`run_at !== null`), `claimDue` intentionally flipped
 *   `enabled = 0` upon claiming; authorization therefore follows `runId`'s
 *   `running` status plus active Bot/project status so legitimate active-Bot
 *   one-off jobs are never falsely skipped.
 */
function verifyBotAuthorizedForJob(
  job: ScheduledJobRow,
): { allowed: true } | { allowed: false; reason: string } {
  if (!job.bot_id) {
    return { allowed: true };
  }
  if (scheduledJobBotHook) {
    return scheduledJobBotHook.verifyBotRunAllowed(job.bot_id);
  }
  const bot = botsDb.getById(job.bot_id);
  if (!bot || bot.status !== 'active') {
    return { allowed: false, reason: 'Target Bot is inactive or missing.' };
  }
  const project = projectsDb.getProjectPath(bot.project_path);
  if (!project || project.isArchived) {
    return { allowed: false, reason: 'Project for target Bot is archived or missing.' };
  }
  if (isProjectForceDeleting(bot.project_path)) {
    return { allowed: false, reason: 'Project for target Bot is being permanently deleted.' };
  }
  return { allowed: true };
}

function verifyScheduledRunAuthorized(
  job: ScheduledJobRow,
  runId: string,
): { allowed: true; latestJob: ScheduledJobRow } | { allowed: false; alreadySettled: boolean; reason: string } {
  const latestJob = scheduledJobsDb.getByIdUnsafe(job.id);
  if (!latestJob) {
    return {
      allowed: false,
      alreadySettled: false,
      reason: 'Scheduled job no longer exists.',
    };
  }

  const runRow = scheduledJobsDb.getRunById(runId);
  if (!runRow) {
    return {
      allowed: false,
      alreadySettled: false,
      reason: 'Scheduled job run record no longer exists.',
    };
  }
  if (runRow.status !== 'running') {
    return {
      allowed: false,
      alreadySettled: true,
      reason: runRow.error ?? 'Scheduled job run was cancelled before execution started.',
    };
  }

  if (isRetiredProvider(latestJob.provider)) {
    return { allowed: false, alreadySettled: false, reason: `PROVIDER_RETIRED: ${PROVIDER_RETIRED_MESSAGE}` };
  }
  if (isProjectForceDeleting(latestJob.project_path)) {
    return {
      allowed: false,
      alreadySettled: false,
      reason: 'Project is being permanently deleted.',
    };
  }

  // Scheduled recurring jobs must still be enabled; one-off jobs (`run_at !== null`)
  // are legitimately disabled by `claimDue` and rely on `runRow.status === 'running'`
  // plus Bot/project active checks below. Manual runs ("Run now") on a paused
  // recurring job stay allowed unless cancelled before launch or blocked by Bot status.
  if (runRow.trigger === 'schedule' && latestJob.run_at === null && latestJob.enabled !== 1) {
    return {
      allowed: false,
      alreadySettled: false,
      reason: 'Scheduled job was disabled before execution started.',
    };
  }

  const botAuth = verifyBotAuthorizedForJob(latestJob);
  if (!botAuth.allowed) {
    return {
      allowed: false,
      alreadySettled: false,
      reason: botAuth.reason,
    };
  }

  return { allowed: true, latestJob };
}

/**
 * Fail-closed atomic session initializer for Bot-bound scheduled jobs (AC-4).
 * Never returns a plain session without `sessions.bot_id === job.bot_id`.
 */
function createBoundBotSessionFailClosed(
  job: ScheduledJobRow,
  previousSessionId: string | null,
  startedAt: Date,
): string {
  if (!job.bot_id) {
    throw new Error('createBoundBotSessionFailClosed requires job.bot_id.');
  }

  const sessionName = buildRunSessionName(job, startedAt);
  if (scheduledJobBotHook) {
    const created = scheduledJobBotHook.createBoundBotSession({
      botId: job.bot_id,
      job,
      previousSessionId,
      sessionName,
    });
    const verified = sessionsDb.getSessionById(created.sessionId);
    if (!verified || verified.bot_id !== job.bot_id) {
      sessionsDb.deleteSessionById(created.sessionId);
      throw new Error(`Bot session initialization failed: session "${created.sessionId}" is not bound to Bot "${job.bot_id}".`);
    }
    return created.sessionId;
  }

  // Fallback when invoked without composition-root hook: enforce the same
  // active-Bot check, atomic binding, permission ceiling, and residual cleanup.
  const bot = botsDb.getById(job.bot_id);
  if (!bot || bot.status !== 'active') {
    throw new Error('Target Bot is inactive or missing.');
  }
  const project = projectsDb.getProjectPath(bot.project_path);
  if (!project || project.isArchived) {
    throw new Error('Project for target Bot is archived or missing.');
  }
  if (isProjectForceDeleting(bot.project_path)) {
    throw new Error('Project for target Bot is being permanently deleted.');
  }

  const previousSession = previousSessionId ? sessionsDb.getSessionById(previousSessionId) : null;
  const options = readScheduledOptions(job.options);
  const resolvedModel = readOptionalString(options.model)?.trim()
    || previousSession?.model
    || bot.default_model
    || null;
  const resolvedEffort = readOptionalString(options.effort)?.trim()
    || previousSession?.effort
    || bot.default_effort
    || null;
  const requestedPermission = readOptionalString(options.permissionMode)?.trim()
    || previousSession?.permission_mode
    || bot.permission_mode;
  const resolvedPermission = (
    requestedPermission === 'bypassPermissions' && bot.permission_mode !== 'bypassPermissions'
  )
    ? bot.permission_mode
    : requestedPermission;

  let createdSessionId: string | null = null;
  try {
    const created = sessionsService.createAppSession(
      job.provider as LLMProvider,
      job.project_path,
      job.prompt,
    );
    createdSessionId = created.sessionId;
    sessionsService.renameSessionById(createdSessionId, sessionName);
    sessionsDb.setSessionBotId(createdSessionId, job.bot_id);
    if (resolvedModel) {
      sessionsDb.setSessionModel(createdSessionId, resolvedModel);
    }
    if (resolvedEffort) {
      sessionsDb.setSessionEffort(createdSessionId, resolvedEffort);
    }
    sessionsDb.setSessionPermissionMode(createdSessionId, resolvedPermission);

    const verified = sessionsDb.getSessionById(createdSessionId);
    if (!verified || verified.bot_id !== job.bot_id) {
      throw new Error(`Bot session initialization failed: session "${createdSessionId}" is not bound to Bot "${job.bot_id}".`);
    }
    return createdSessionId;
  } catch (error) {
    if (createdSessionId) {
      sessionsDb.deleteSessionById(createdSessionId);
    }
    throw error;
  }
}

/**
 * Resolves the session an occurrence runs in.
 *
 * `reuse` jobs run in their bound conversation; `new` jobs get a session per
 * occurrence so a daily job's context never accumulates and each run reads as
 * its own conversation in the sidebar. Bot-bound jobs always initialize and
 * verify `sessions.bot_id === job.bot_id` fail-closed (AC-4).
 */
function resolveRunSession(job: ScheduledJobRow, startedAt: Date = new Date()): string {
  if (job.bot_id) {
    if (job.session_mode === 'reuse' && job.session_id) {
      const bound = sessionsDb.getSessionById(job.session_id);
      if (bound && !bound.isArchived) {
        if (bound.bot_id !== job.bot_id) {
          throw new Error(
            `Scheduled Bot job "${job.id}" points to session "${job.session_id}" with mismatched bot_id.`,
          );
        }
        return job.session_id;
      }
      if (bound && bound.bot_id !== job.bot_id) {
        throw new Error(
          `Scheduled Bot job "${job.id}" points to session "${job.session_id}" with mismatched bot_id.`,
        );
      }
      // Original bound session was deleted or archived: atomically create and rebind a fresh active Bot session.
      const replacementSessionId = createBoundBotSessionFailClosed(
        job,
        bound ? bound.session_id : null,
        startedAt,
      );
      const rebound = scheduledJobsDb.update(job.user_id, job.id, { sessionId: replacementSessionId });
      if (!rebound) {
        sessionsDb.deleteSessionById(replacementSessionId);
        throw new Error(`Failed to bind replacement Bot session "${replacementSessionId}" to job "${job.id}".`);
      }
      broadcastScheduledJobsChanged();
      return replacementSessionId;
    }

    const freshSessionId = createBoundBotSessionFailClosed(job, null, startedAt);
    if (job.session_mode === 'reuse') {
      const rebound = scheduledJobsDb.update(job.user_id, job.id, { sessionId: freshSessionId });
      if (!rebound) {
        sessionsDb.deleteSessionById(freshSessionId);
        throw new Error(`Failed to bind Bot session "${freshSessionId}" to job "${job.id}".`);
      }
      broadcastScheduledJobsChanged();
    }
    return freshSessionId;
  }

  if (job.session_mode === 'reuse' && job.session_id) {
    return job.session_id;
  }

  const created = sessionsService.createAppSession(
    job.provider as LLMProvider,
    job.project_path,
    job.prompt,
  );
  sessionsService.renameSessionById(created.sessionId, buildRunSessionName(job, startedAt));
  if (job.session_mode === 'reuse') {
    const rebound = scheduledJobsDb.update(job.user_id, job.id, { sessionId: created.sessionId });
    if (!rebound) {
      sessionsDb.deleteSessionById(created.sessionId);
      throw new Error(`Failed to bind session "${created.sessionId}" to job "${job.id}".`);
    }
    broadcastScheduledJobsChanged();
  }
  return created.sessionId;
}

/**
 * One `reuse`-job session rotation, handed to the hook the composition root
 * registered. Consumers like the Bot module follow these events to carry
 * their own binding onto the fresh session; `scheduled-jobs` must not import
 * those modules statically, so the server entrypoint wires the callback.
 */
export type ScheduledJobRotationEvent = {
  /** The job row as claimed at dispatch time — its `session_id` still holds the old session; read the ids below instead. */
  job: ScheduledJobRow;
  /** The session the job just moved off; still unarchived while the hook runs. */
  previousSessionId: string;
  newSessionId: string;
};

type ScheduledJobRotationHook = (event: ScheduledJobRotationEvent) => void | Promise<void>;

/**
 * The rotation hook slot. A throwing or rejecting hook is logged and dropped —
 * it must never fail the rotation or the occurrence that triggered it.
 */
let rotationHook: ScheduledJobRotationHook | null = null;

/**
 * Sets (or clears with `null`) the rotation callback. Registered by the server
 * entrypoint on behalf of consumer modules; tests pass `null` to isolate.
 */
export function setScheduledJobRotationHook(hook: ScheduledJobRotationHook | null): void {
  rotationHook = hook;
}

/**
 * Moves a rotating `reuse` job onto a fresh session once its bound one is
 * `rotate_after_days` old, and archives the old one.
 *
 * Reusing one session forever makes it ever slower to open — compaction only
 * shrinks what the model sees, every earlier turn stays in the transcript — so
 * a rotating job keeps one live conversation in the sidebar while bounding its
 * length. Age is read from the session itself, so binding a job to an already
 * old session rotates on its next run. A session with a run in flight is left
 * alone: the caller then records the occurrence as skipped, and the next one
 * rotates.
 */
async function rotateReuseSessionIfDue(job: ScheduledJobRow, now: Date): Promise<ScheduledJobRow> {
  if (job.session_mode !== 'reuse' || !job.session_id || !job.rotate_after_days) {
    return job;
  }

  const bound = sessionsDb.getSessionById(job.session_id);
  const createdAt = bound ? Date.parse(bound.created_at) : Number.NaN;
  if (Number.isNaN(createdAt) || now.getTime() - createdAt < job.rotate_after_days * DAY_MS) {
    return job;
  }
  if (chatRunRegistry.isProcessing(job.session_id)) {
    return job;
  }

  let newSessionId: string;
  if (job.bot_id) {
    // Atomic fail-closed Bot rotation (AC-4): initialize and verify `sessions.bot_id`
    // and clamped execution options BEFORE switching `scheduled_jobs.session_id`.
    // Any failure throws and fails the run without ever running a plain session.
    newSessionId = createBoundBotSessionFailClosed(job, job.session_id, now);
    const updatedJob = scheduledJobsDb.update(job.user_id, job.id, { sessionId: newSessionId });
    if (!updatedJob) {
      sessionsDb.deleteSessionById(newSessionId);
      throw new Error(`Failed to rebind scheduled Bot job "${job.id}" to rotated session "${newSessionId}".`);
    }
    broadcastScheduledJobsChanged();
  } else {
    const created = sessionsService.createAppSession(
      job.provider as LLMProvider,
      job.project_path,
      job.prompt,
    );
    newSessionId = created.sessionId;
    sessionsService.renameSessionById(newSessionId, buildRunSessionName(job, now));
    // The outgoing session's model/effort/permission mode are the only record of
    // what this job should keep running with. Without them the fresh session
    // falls back to the engine's current default model, which can belong to an
    // unrelated (or unusable) provider group — the job silently changes models
    // on rotation — and drops to the default permission mode.
    if (bound?.model) {
      sessionsDb.setSessionModel(newSessionId, bound.model);
    }
    if (bound?.effort) {
      sessionsDb.setSessionEffort(newSessionId, bound.effort);
    }
    if (bound?.permission_mode) {
      sessionsDb.setSessionPermissionMode(newSessionId, bound.permission_mode);
    }
    scheduledJobsDb.update(job.user_id, job.id, { sessionId: newSessionId });
    broadcastScheduledJobsChanged();
  }

  // Fired after the rotation is committed (fresh session bound) but before the
  // old one is archived, so the consumer can still read it. A consumer must
  // never take the occurrence down with it.
  if (rotationHook) {
    try {
      await rotationHook({
        job,
        previousSessionId: job.session_id,
        newSessionId,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[ScheduledJobs] Session rotation hook failed', {
        jobId: job.id,
        previousSessionId: job.session_id,
        newSessionId,
        error: message,
      });
    }
  }

  try {
    await sessionsService.deleteOrArchiveSessionById(job.session_id);
  } catch (error) {
    // The job already moved on; a session left in the sidebar is cosmetic.
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[ScheduledJobs] Could not archive the rotated-out session', {
      jobId: job.id,
      sessionId: job.session_id,
      error: message,
    });
  }

  return { ...job, session_id: newSessionId };
}

/**
 * Gives a run session a model selection when it has none of its own.
 *
 * A `new` job creates a fresh session per occurrence, so there is no bound
 * session to inherit from; without a selection the engine falls back to its
 * current default model, which can belong to a different provider group
 * entirely (and may not even be connected). Follow, in order: an explicit
 * `options.model`, the job's most recent run session, the workspace's most
 * recent session for the same provider, and finally the provider's catalog
 * default. A session that already records its own model (a `reuse` job, or a
 * user pick) is left untouched.
 */
async function ensureRunSessionModel(job: ScheduledJobRow, sessionId: string): Promise<void> {
  const session = sessionsDb.getSessionById(sessionId);
  if (!session || session.model) {
    return;
  }

  const options = readScheduledOptions(job.options);
  const selectedModel = readOptionalString(options.model)?.trim();
  const selectedEffort = readOptionalString(options.effort)?.trim();

  if (selectedModel) {
    sessionsDb.setSessionModel(sessionId, selectedModel);
    if (selectedEffort) {
      sessionsDb.setSessionEffort(sessionId, selectedEffort);
    }
    return;
  }

  // The job's own last run is the conversation the user most recently saw,
  // so its selection is the closest thing to "what this task runs with".
  for (const previousRun of scheduledJobsDb.listRuns(job.id, 10)) {
    if (!previousRun.session_id) {
      continue;
    }
    const previousSession = sessionsDb.getSessionById(previousRun.session_id);
    if (previousSession?.provider === job.provider && previousSession.model) {
      sessionsDb.setSessionModel(sessionId, previousSession.model);
      if (previousSession.effort) {
        sessionsDb.setSessionEffort(sessionId, previousSession.effort);
      }
      return;
    }
  }

  // A job that has not run yet (or whose old sessions are gone) continues
  // with what the workspace last ran for this provider.
  const projectModel = sessionsDb.getSessionsByProjectPath(job.project_path)
    .filter((candidate) => candidate.provider === job.provider && candidate.model)
    .sort((left, right) => (
      Date.parse(right.updated_at ?? right.created_at)
      - Date.parse(left.updated_at ?? left.created_at)
    ))[0];
  if (projectModel?.model) {
    sessionsDb.setSessionModel(sessionId, projectModel.model);
    if (projectModel.effort) {
      sessionsDb.setSessionEffort(sessionId, projectModel.effort);
    }
    return;
  }

  // Last resort: the provider's own catalog default. It is still a model
  // this provider can route, unlike the engine's free-model fallback. The
  // catalog can be unresolvable (a CLI that is missing or briefly failing),
  // and that must not fail the occurrence — the engine's own default covers
  // this run, so the selection stays best-effort.
  try {
    const providerDefault = await providerModelsService.resolveSessionModel(
      job.provider as LLMProvider,
    );
    if (providerDefault.model) {
      sessionsDb.setSessionModel(sessionId, providerDefault.model);
      if (providerDefault.effort) {
        sessionsDb.setSessionEffort(sessionId, providerDefault.effort);
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[ScheduledJobs] Could not resolve a catalog default model; the run continues on the engine default', {
      jobId: job.id,
      provider: job.provider,
      error: message,
    });
  }
}

/**
 * Runs one claimed occurrence and records how it ended.
 *
 * Never interrupts a run already in progress: a recurring job can wait for the
 * next occurrence, and a conversation the user is actively working in must not
 * be cut off by a timer. A busy session is recorded as `skipped`, everything
 * else that failed as `failed`.
 */
export async function executeScheduledJobRun(
  job: ScheduledJobRow,
  runId: string,
  runtime: ProviderRuntimeGateway,
  now: Date = new Date(),
): Promise<void> {
  let botLease: ScheduledJobBotRunLease | null = null;
  try {
    // Pre-check #1 (AC-3): before acquiring Bot lock or rotating/creating any session.
    const initialAuth = verifyScheduledRunAuthorized(job, runId);
    if (!initialAuth.allowed) {
      if (!initialAuth.alreadySettled) {
        scheduledJobsDb.finishRunIfRunning(runId, job.id, 'skipped', initialAuth.reason);
      }
      return;
    }

    let currentJob = initialAuth.latestJob;
    if (currentJob.bot_id && scheduledJobBotHook) {
      botLease = scheduledJobBotHook.tryAcquireBotRun(currentJob.bot_id, currentJob.session_id ?? '');
      if (!botLease) {
        scheduledJobsDb.finishRunIfRunning(
          runId,
          job.id,
          'skipped',
          'Another run is already in progress for this bot.',
        );
        return;
      }

      // Pre-check #2 (AC-3): close any pause/archive race before acquiring the Bot lock.
      const lockedAuth = verifyScheduledRunAuthorized(currentJob, runId);
      if (!lockedAuth.allowed) {
        if (!lockedAuth.alreadySettled) {
          scheduledJobsDb.finishRunIfRunning(runId, job.id, 'skipped', lockedAuth.reason);
        }
        return;
      }
      currentJob = lockedAuth.latestJob;
    }

    const runJob = await rotateReuseSessionIfDue(currentJob, now);
    const sessionId = resolveRunSession(runJob, now);
    botLease?.updateSessionId(sessionId);
    // The run row was opened with the bound session (or none, for `new`).
    if (sessionId !== job.session_id) {
      scheduledJobsDb.setRunSession(runId, sessionId);
    }

    if (runJob.session_mode === 'reuse' && chatRunRegistry.isProcessing(sessionId)) {
      scheduledJobsDb.finishRunIfRunning(
        runId,
        job.id,
        'skipped',
        'A run was already in progress for this session.',
      );
      return;
    }

    // Snapshot whether this `reuse` session already owns its own model selection
    // before `ensureRunSessionModel` fills in an empty session, so subsequent runs
    // (or rebound sessions) never overwrite the conversation's model/effort with
    // stale task options.
    const preRunSession = sessionsDb.getSessionById(sessionId);
    const preserveBoundSessionModel = runJob.session_mode === 'reuse' && Boolean(preRunSession?.model);

    // A fresh `new`-mode session (or a reused one that never recorded a
    // selection) starts from the task's last-known model instead of the
    // engine's default.
    await ensureRunSessionModel(runJob, sessionId);

    // Pre-check #3 (AC-3): before handing off to `runDetachedChatTurn`.
    const preLaunchAuth = verifyScheduledRunAuthorized(runJob, runId);
    if (!preLaunchAuth.allowed) {
      if (!preLaunchAuth.alreadySettled) {
        scheduledJobsDb.finishRunIfRunning(runId, job.id, 'skipped', preLaunchAuth.reason);
      }
      return;
    }

    const turnOptions = readScheduledOptions(runJob.options);
    if (preserveBoundSessionModel) {
      delete turnOptions.model;
      delete turnOptions.effort;
    }

    let engineError: string | undefined;
    const result = await runDetachedChatTurn(
      {
        sessionId,
        onOutboundEvent: (message) => {
          if (message.kind === 'error' && typeof message.content === 'string') {
            engineError = message.content;
          }
        },
        userId: runJob.user_id,
        content: runJob.prompt,
        options: turnOptions,
        ...(runJob.bot_id ? { botRunSource: 'scheduled' as const } : {}),
        ...(botLease ? { botRunToken: botLease.runToken } : {}),
        unattendedApprovalTimeoutMs: resolveUnattendedApprovalTimeoutMs(),
        // Atomically consume the revocable launch permit right before engine takeover
        // (after async wakeup memory loading and any other pre-run awaits complete).
        onBeforeEngineLaunch: () => scheduledJobsDb.consumeLaunchPermit(
          runId,
          (latestJob) => {
            if (isProjectForceDeleting(latestJob.project_path)) {
              return { allowed: false, reason: 'Project is being permanently deleted.' };
            }
            return verifyBotAuthorizedForJob(latestJob);
          },
        ),
      },
      { runtime },
    );

    if (!result.started) {
      // The pre-check above already ruled out a busy session, so a failure to
      // start now is either a revoked launch permit, a race, or a session/provider
      // that is gone. `finishRunIfRunning` preserves any pre-launch `skipped` state.
      const sessionGone = !sessionsDb.getSessionById(sessionId);
      const status = sessionGone ? 'failed' : 'skipped';
      scheduledJobsDb.finishRunIfRunning(runId, job.id, status, result.error ?? 'The run did not start.');
      return;
    }

    // `run()` can resolve without throwing while the turn itself ended badly:
    // Codex reports that through `terminalStatus`, whereas Claude/other engines
    // emit `error` + `complete(exitCode: 1)` (`endReason: 'engine_failed'`) and
    // return `undefined`. Input-acceptance engines may still resolve before a
    // terminal state exists (`unknown`); in that case the start is what this
    // run can record.
    const engineFailed = result.terminalStatus === 'failed'
      || result.endReason === 'engine_failed';
    const turnInterrupted = result.terminalStatus === 'interrupted'
      || result.endReason === 'client_abort'
      || result.endReason === 'superseded';
    const status = result.error || engineFailed || turnInterrupted ? 'failed' : 'succeeded';
    const detail = result.error
      ?? (engineFailed
        ? (engineError || 'The turn failed.')
        : turnInterrupted
          ? (engineError || 'The turn was interrupted.')
          : null);
    scheduledJobsDb.finishRunIfRunning(runId, job.id, status, detail);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    scheduledJobsDb.finishRunIfRunning(runId, job.id, 'failed', message);
  } finally {
    botLease?.release();
    scheduledJobsDb.pruneRuns(job.id, SCHEDULED_JOB_RUN_HISTORY_LIMIT);
  }
}

/**
 * Launches one claimed or manual scheduled run in the background, tracking it
 * in `activeRunPromises` and broadcasting updated job status the moment it
 * settles (without waiting for slower sibling runs).
 */
function launchTrackedScheduledRun(
  job: ScheduledJobRow,
  runId: string,
  runtime: ProviderRuntimeGateway,
  startedAt: Date = new Date(),
  logContext: string = 'Scheduled run',
): Promise<void> {
  const runPromise = executeScheduledJobRun(job, runId, runtime, startedAt)
    .catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      console.error(`[ScheduledJobs] ${logContext} failed`, { jobId: job.id, runId, error: message });
    })
    .finally(() => {
      activeRunPromises.delete(runPromise);
      // Record-level outcome (last status) is now persisted; notify clients immediately.
      broadcastScheduledJobsChanged();
    });
  activeRunPromises.add(runPromise);
  return runPromise;
}

/**
 * Synchronously claims all due occurrences and kicks off each non-missed run
 * independently in the background so one slow or approval-parked occurrence
 * never starves subsequent polling ticks.
 */
function claimAndLaunchDueScheduledJobs(
  runtime: ProviderRuntimeGateway,
  now: Date = new Date(),
): { claimedCount: number; runPromises: Promise<void>[] } {
  const claimed = scheduledJobsService.claimDue(now);
  if (claimed.length === 0) {
    return { claimedCount: 0, runPromises: [] };
  }
  // Claiming advanced each job's next run (and disabled fired one-offs).
  broadcastScheduledJobsChanged();

  // Concurrently & detached from the poll loop: a long-running or approval-parked
  // job must not block later jobs from being claimed before their missed-grace
  // window expires. Two jobs landing on the same session or Bot still cannot race
  // a run into it — the session/Bot registries turn the loser into `skipped`.
  const runPromises: Promise<void>[] = [];
  for (const entry of claimed) {
    if (entry.missed) {
      continue;
    }
    runPromises.push(launchTrackedScheduledRun(entry.job, entry.runId, runtime, now));
  }
  return { claimedCount: claimed.length, runPromises };
}

/**
 * Runs every occurrence whose time has come and waits for those claimed runs
 * to settle.
 *
 * Exported so tests can drive one pass deterministically without waiting on
 * the polling timer.
 */
export async function dispatchDueScheduledJobs(
  runtime: ProviderRuntimeGateway,
  now: Date = new Date(),
): Promise<number> {
  const { claimedCount, runPromises } = claimAndLaunchDueScheduledJobs(runtime, now);
  if (runPromises.length > 0) {
    await Promise.all(runPromises);
  }
  return claimedCount;
}

/**
 * Starts the poll that fires scheduled jobs.
 *
 * The schedule lives in the database, so jobs survive a restart; occurrences
 * that came due while the server was down are either run late (inside the
 * grace window) or recorded as missed, then the job continues on its cadence.
 */
export function initializeScheduledJobDispatcher(
  runtime: ProviderRuntimeGateway,
  options: InitializeScheduledJobDispatcherOptions = {},
): void {
  if (pollTimer) {
    return;
  }

  runtimeGateway = runtime;
  const stranded = scheduledJobsDb.sweepRunningRuns('Interrupted by a server restart.');
  if (stranded > 0) {
    console.warn(`[ScheduledJobs] Marked ${stranded} interrupted run(s) as failed`);
  }

  const poll = () => {
    // The feature switch is the whole feature: while it is off, tasks are kept
    // but nothing fires, so "disabled" cannot mean "still running in the dark".
    if (!scheduledJobsSettingsService.isEnabled()) {
      return;
    }
    // Guard only the synchronous claim-and-launch phase against re-entrancy;
    // launched runs execute independently in the background so one slow or
    // approval-parked turn never freezes the scheduler for other due jobs.
    if (claimInFlight) {
      return;
    }
    claimInFlight = true;
    try {
      claimAndLaunchDueScheduledJobs(runtime);
      scheduledJobBotHook?.pollAgendaChecks?.(runtime);
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ScheduledJobs] Dispatch pass failed', { error: message });
    } finally {
      claimInFlight = false;
    }
  };

  const intervalMs = typeof options.pollIntervalMs === 'number'
    && Number.isFinite(options.pollIntervalMs)
    && options.pollIntervalMs > 0
    ? options.pollIntervalMs
    : POLL_INTERVAL_MS;

  pollTimer = setInterval(poll, intervalMs);
  // Never keep the process alive just to poll for scheduled jobs.
  pollTimer.unref?.();

  // Catch up on anything that came due while the server was not running.
  poll();
}

/**
 * Starts a manual run from the API, outside the schedule.
 *
 * The run row is opened before execution starts so the history shows it as in
 * flight immediately; `next_run_at` is untouched, so "Run now" never shifts
 * the cadence.
 */
export async function runScheduledJobNow(userId: number, id: string): Promise<{ runId: string }> {
  const { job, runId } = scheduledJobsService.requestManualRun(userId, id);
  if (!runtimeGateway) {
    throw new Error('The scheduled-jobs dispatcher is not initialized.');
  }

  void launchTrackedScheduledRun(job, runId, runtimeGateway, new Date(), 'Manual run');

  return { runId };
}

export function closeScheduledJobDispatcher(): void {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  claimInFlight = false;
  runtimeGateway = null;
}
