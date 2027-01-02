/**
 * Antigravity Runtime Provider
 *
 * Implements IProviderRuntime for Google Antigravity CLI (`agy`) over its
 * resident ACP (`agy acp`) transport.
 *
 * @module antigravity-runtime.provider
 */

import fsSync from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { notifyRunFailed, notifyRunStopped, rememberSessionReplyPreview } from '@/modules/notifications/index.js';
import {
  appendFilesInputTag,
  appendImagesInputTag,
  normalizeAttachmentDescriptors,
} from '@/shared/image-attachments.js';
import {
  LOCAL_AGENT_TASK_TYPE,
  LOCAL_BASH_TASK_TYPE,
  createBackgroundTasksStatusMessage,
  createTaskStatusMessage,
} from '@/modules/providers/shared/background-work/task-status.js';
import { antigravitySessionTitleService } from '@/modules/providers/services/antigravity-session-title.service.js';
import type { IProviderRuntime } from '@/shared/interfaces.js';
import type {
  AcpCardOutcome,
  ActiveBackgroundTask,
  AnyRecord,
  ApprovalNoteStatus,
  NormalizedMessage,
  PermissionDecisionReceipt,
  PermissionNoteDeliveryStage,
  PermissionNoteTiming,
  ProviderCumulativeTokenUsage,
  ProviderPermissionDecision,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SessionBackgroundWork,
  SessionDynamicMcpServer,
} from '@/shared/types.js';
import {
  AppError,
  createCompleteMessage,
  createNormalizedMessage,
  generateMessageId,
  isAutoApprovedManagedMcpTool,
  permissionDecisionReceipt,
  readObjectRecord,
  readOptionalString,
  sanitizeLeafDirectoryName,
} from '@/shared/utils.js';

import { getAntigravityAcpDataRoot, getAntigravityDataRoot, getAntigravityTranscriptCandidates } from './antigravity-data-root.js';
import { createApprovalNoteTracker } from './antigravity-approval-notes.js';
import { listAntigravityApprovalNoteStatuses } from './antigravity-approval-note-history.js';
import { readAntigravityConversationContextWindow } from './antigravity-context-window.js';
import { askAntigravitySideQuestion } from './antigravity-fork.provider.js';
import { tryResolveEnginePath } from './antigravity-engine-path.js';
import { createAgentTranscriptTail } from './antigravity-agent-tail.js';
import { AntigravityMcpProvider } from './antigravity-mcp.provider.js';
import { AntigravitySessionsProvider } from './antigravity-sessions.provider.js';
import { readCanonicalAntigravityTranscript } from './antigravity-transcript.provider.js';
import {
  antigravityBackgroundWork,
  buildAntigravityAgentToolId,
  buildAntigravityToolRowId,
  createAntigravityAgentRow,
  isAgentMidStep,
  judgeAntigravityAgent,
  readAgentReports,
  readAgentTranscriptStamp,
  readInvokedAgentSpecs,
  readSpawnReceipts,
} from './antigravity-subagent.js';
import type { AntigravityAcpClient } from './antigravity-acp-client.js';
import { AntigravityAcpSessionManager, readMaxResidentSessions } from './antigravity-acp-session-manager.js';
import { AntigravityAcpTranslator } from './antigravity-acp-translator.js';
import { antigravityAcpCards, formatQuestionAnswers } from './antigravity-acp-bridge.js';
import { ANTIGRAVITY_QUESTION_TOOL as QUESTION_TOOL_NAME } from './antigravity-question.js';

/** The live `tool_result` carrying an agent's final report back to its `Agent` card. */
function createAgentReportResult(sessionId: string | null, toolId: string, report: string): NormalizedMessage {
  return createNormalizedMessage({
    id: `${buildAntigravityToolRowId(sessionId, toolId)}_result`,
    kind: 'tool_result',
    toolId,
    content: report,
    isError: false,
    sessionId,
    provider: PROVIDER,
  });
}

const PROVIDER = 'antigravity';
const antigravityProjectMcp = new AntigravityMcpProvider();

/**
 * Merges project-level Antigravity MCP servers with runtime-injected dynamic
 * servers (e.g. `cloudcli-bot`), letting explicit dynamic servers win on name
 * collisions so repo configs cannot shadow CloudCLI-managed bridges.
 */
function mergeAntigravityAcpMcpServers(
  projectServers: readonly SessionDynamicMcpServer[],
  dynamicServers: readonly SessionDynamicMcpServer[] | undefined,
): SessionDynamicMcpServer[] {
  const merged = new Map<string, SessionDynamicMcpServer>();
  for (const server of projectServers) {
    merged.set(server.name, server);
  }
  for (const server of dynamicServers ?? []) {
    merged.set(server.name, server);
  }
  return [...merged.values()];
}

/**
 * Serializes each session's snapshot writes: the step and result persists can
 * be issued a few milliseconds apart, and two concurrent `writeFile` calls on
 * one path interleave into a torn file that JSON parsing then rejects. The
 * entry drops once it is the settled tail, so the map stays at in-flight
 * chains only.
 */
const tokenUsagePersistChains = new Map<string, Promise<void>>();

/**
 * Persists token usage snapshot into session's brain directory for offline / reloaded queries.
 */
async function persistAntigravityTokenUsage(sessionId: string, tokenBudget: unknown): Promise<void> {
  const safeId = sanitizeLeafDirectoryName(sessionId, 'antigravity session id');
  // ACP sessions keep their brain under the managed data directory; the first
  // root that already holds this session's brain wins.
  const brainDir = [getAntigravityDataRoot(), getAntigravityAcpDataRoot()]
    .map((root) => path.join(root, 'brain', safeId))
    .find((dir) => fsSync.existsSync(dir));
  if (!brainDir) return;
  const usageFile = path.join(brainDir, 'token_usage.json');
  const content = JSON.stringify(tokenBudget, null, 2);
  const write = (tokenUsagePersistChains.get(safeId) ?? Promise.resolve())
    .then(() => fsp.writeFile(usageFile, content, 'utf8'));
  tokenUsagePersistChains.set(safeId, write);
  try {
    await write;
  } catch {
    // Best-effort persistence
  } finally {
    if (tokenUsagePersistChains.get(safeId) === write) {
      tokenUsagePersistChains.delete(safeId);
    }
  }
}

/**
 * Reads one engine usage record (`step_update.usage` or `result.usage`) into
 * the used/input/output triplet shared by the token budget frames and the
 * persisted snapshot. Missing numbers count as zero; `total_tokens` wins as
 * the used value, otherwise input + output. agy bills cache reads only in
 * `total_tokens` (`input_tokens` stays fresh-only), so the difference folds
 * into the input half — the same "input includes cache hits" reading every
 * other provider's cumulative block reports.
 */
function readAntigravityUsageRecord(usage: AnyRecord | null): ProviderCumulativeTokenUsage {
  const freshInputTokens = Number(usage?.input_tokens ?? usage?.inputTokens ?? usage?.prompt_tokens ?? 0) || 0;
  const outputTokens = Number(usage?.output_tokens ?? usage?.outputTokens ?? usage?.completion_tokens ?? usage?.candidates_tokens ?? 0) || 0;
  const used = Number(usage?.total_tokens ?? usage?.totalTokens ?? (freshInputTokens + outputTokens)) || 0;
  // Zero for records whose input already includes cache (used == input + output).
  const cacheTokens = Math.max(0, used - freshInputTokens - outputTokens);
  return { used, inputTokens: freshInputTokens + cacheTokens, outputTokens };
}

/**
 * How long a run may go without any output activity before it is considered
 * hung and killed. 30 minutes leaves room for a deep subagent review: while
 * the root agent waits on a subagent its own stream is completely silent.
 */
const DEFAULT_IDLE_TIMEOUT = '30m';

/**
 * How long a followed agent's transcript may stay unchanged, outside a running
 * step, after the engine ended the turn (ACP path). agy 1.5.25 ends a subagent
 * without a report when its command is refused and returns `end_turn` at once;
 * nothing then would ever settle that agent. An agent between steps writes its
 * next row within seconds (46 s at most across 1,218 measured steps), so one
 * silent for this long is read as abandoned and settled from what it wrote.
 * Overridable with `CLOUDCLI_ANTIGRAVITY_AGENT_QUIET_TIMEOUT`.
 */
const DEFAULT_AGENT_QUIET_TIMEOUT = '60s';

/**
 * Parses a Go duration string (`30m`, `90s`, `1h30m`, `500ms`) into
 * milliseconds. Returns null when the string carries no recognizable unit, so
 * an unparsable override degrades to the default rather than to no timeout at
 * all. `0` is preserved as "no limit", matching agy's own `--print-timeout 0`.
 */
function parseGoDurationMs(value: string): number | null {
  const trimmed = value.trim();
  if (/^0[a-z]*$/i.test(trimmed)) return 0;
  const units: Record<string, number> = { ms: 1, s: 1_000, m: 60_000, h: 3_600_000 };
  const matches = [...trimmed.matchAll(/(\d+(?:\.\d+)?)(ms|s|m|h)/gi)];
  if (matches.length === 0) return null;
  return matches.reduce((total, [, amount, unit]) => total + Number(amount) * units[unit.toLowerCase()], 0);
}

/**
 * Monotonic counter for process keys of runs without a session ID, so
 * concurrent keyless runs can never collide on `agy_acp_<timestamp>`.
 */
let keylessRunCounter = 0;

/**
 * The agents a session is waiting on, in the shape the composer's strip lists.
 * `id` is the id of each agent's `Agent` card.
 */
export function getAntigravityBackgroundTasksForSession(sessionId: string): ActiveBackgroundTask[] {
  return antigravityBackgroundWork.listStripTasks(sessionId);
}

/** How long a run waits for its agents' final transcript reads before settling. */
const AGENT_TAIL_FINAL_READ_TIMEOUT_MS = 5_000;

/** Retry parent reports after the contentless live notice, including delayed transcript writes. */
const AGENT_REPORT_POLL_INTERVAL_MS = 2_000;

/**
 * How long after the engine last reports on an `invoke_subagent` call its
 * receipt may still land in the transcript (ACP path). The receipt is written
 * within a second of the call, and the next poll reads it. A call still
 * without one after this created no agent this runtime can follow: it stops
 * holding the turn open, and takes no later receipt that may belong to a
 * newer call.
 */
const UNBOUND_SPAWN_GRACE_MS = 3 * AGENT_REPORT_POLL_INTERVAL_MS;

//----------------- Replay-guard classification (cursor-based) ------------

/** Longest chunk head the classifier matches on (long chunks may drift in their tail). */
const REPLAY_CHUNK_HEAD = 120;
/** How far past the cursor a replayed chunk may sit and still count as continuation. */
const REPLAY_SKIP_WINDOW = 200;
/** Suffix length the buffered-replay verdict aligns against the tail with. */
const REPLAY_BUFFER_PROBE = 400;

/**
 * What the replay guard concluded about a chunk or the buffered stretch:
 * `replay` carries the tail position the replay has consumed up to (the
 * guard resumes consuming from there), `live` ends the guard. Shared by
 * `consumeReplayChunk` and `classifyBufferedReplay`; exported for the runtime
 * tests (consumer: antigravity-acp-runtime.test).
 */
export type ReplayVerdict =
  | { verdict: 'replay'; nextCursor: number }
  | { verdict: 'live' };

/**
 * Consumes one streamed chunk against the tail a resumed session replays,
 * saying whether it is still replay and where the replay has progressed to.
 *
 * Replay is chronological and ends exactly at the tail's end, so a chunk can
 * only be replay when it continues the tail *at the cursor* — a global
 * `includes` misclassified the model's first real chunk whenever that short
 * fragment happened to occur anywhere in the tail, and the lost leading text
 * left the client's streamed placeholder unable to reconcile with the
 * persisted row (a reply shown twice). Rules:
 *
 * - whitespace cannot be classified: it holds as replay without advancing
 *   (the previous matcher's behavior);
 * - a cursor at or past the tail's end means the tail is fully consumed —
 *   everything after is the model's fresh output by definition;
 * - the chunk head (first `REPLAY_CHUNK_HEAD` chars, the previous probe
 *   width) must continue at the cursor, or sit within `REPLAY_SKIP_WINDOW`
 *   of it (history cleaning shifts boundaries by whitespace), or overlap the
 *   tail's end (the engine repeats already-delivered boundary text).
 * Exported for the runtime tests (consumer: antigravity-acp-runtime.test).
 */
export function consumeReplayChunk(
  tailText: string | null,
  cursor: number,
  chunkText: string,
): ReplayVerdict {
  if (!chunkText.trim()) return { verdict: 'replay', nextCursor: cursor };
  if (!tailText || cursor >= tailText.length) return { verdict: 'live' };
  const head = chunkText.length > REPLAY_CHUNK_HEAD ? chunkText.slice(0, REPLAY_CHUNK_HEAD) : chunkText;
  if (tailText.startsWith(head, cursor)) {
    return { verdict: 'replay', nextCursor: Math.min(cursor + chunkText.length, tailText.length) };
  }
  const driftIndex = tailText.indexOf(head, cursor);
  if (driftIndex >= 0 && driftIndex - cursor <= REPLAY_SKIP_WINDOW) {
    return { verdict: 'replay', nextCursor: Math.min(driftIndex + chunkText.length, tailText.length) };
  }
  if (tailText.endsWith(head.slice(0, 40))) {
    return { verdict: 'replay', nextCursor: tailText.length };
  }
  return { verdict: 'live' };
}

/**
 * Classifies the text buffered while the tail was still being read, once the
 * tail is known. The buffer holds the resumed session's replayed history,
 * which ends at the tail's end — when the buffer's own ending aligns with the
 * tail, everything buffered is replay (the common path: the tail read
 * finishes after the replay has streamed past). A buffer whose ending sits
 * mid-tail means the replay stopped partway and later chunks must keep
 * consuming from there; a buffer whose ending aligns with nothing is already
 * carrying the model's fresh text. Exported for the runtime tests
 * (consumer: antigravity-acp-runtime.test).
 */
export function classifyBufferedReplay(
  tailText: string | null,
  bufferText: string,
): ReplayVerdict {
  if (!tailText) return { verdict: 'live' };
  // Align on the longest suffix both texts share: a tail shorter than the
  // probe window still aligns (the replay's final chars are the tail's).
  const probeLength = Math.min(REPLAY_BUFFER_PROBE, bufferText.length, tailText.length);
  const bufferSuffix = bufferText.slice(-probeLength);
  if (!bufferSuffix.trim()) {
    // Whitespace cannot be classified: hold as replay, cursor unmoved.
    return { verdict: 'replay', nextCursor: 0 };
  }
  if (tailText.endsWith(bufferSuffix)) {
    return { verdict: 'replay', nextCursor: tailText.length };
  }
  const midTailIndex = tailText.indexOf(bufferSuffix);
  if (midTailIndex >= 0) {
    return { verdict: 'replay', nextCursor: midTailIndex + bufferSuffix.length };
  }
  if (tailText.endsWith(bufferSuffix.slice(0, 40))) {
    return { verdict: 'replay', nextCursor: tailText.length };
  }
  return { verdict: 'live' };
}

//----------------- /Replay-guard classification ------------

/**
 * The resident ACP session manager. One instance serves every session; the
 * engine path is resolved on first construction and kept for the process's
 * lifetime (an engine reinstall takes effect on restart).
 */
let acpManagerInstance: AntigravityAcpSessionManager | null = null;
/**
 * Read the live chat picker without creating or waking an engine.
 * Consumers: `antigravity.provider.ts` and `antigravity-acp-runtime.test.ts`.
 */
export const readAntigravitySessionCatalog = (appSessionId: string) =>
  acpManagerInstance?.getSessionCatalog(appSessionId) ?? null;

const getAcpManager = (): AntigravityAcpSessionManager => {
  if (!acpManagerInstance) {
    const enginePath = tryResolveEnginePath() ?? '';
    acpManagerInstance = new AntigravityAcpSessionManager({
      hasPendingCards: (appSessionId) => antigravityAcpCards.hasForSession(appSessionId),
      onSessionExit: (appSessionId, info, client) => {
        console.info(`[AntigravityAcp] Session ${appSessionId} engine exited (code: ${info.code}, signal: ${info.signal})`);
        if (acpRoutedClients.get(appSessionId) !== client) return;
        acpRoutedClients.delete(appSessionId);
        acpRoutedTranslators.delete(appSessionId);
        acpLastBills.delete(appSessionId);
        antigravityAcpCards.retractAllForSession(appSessionId, { allow: false, closed: true, message: 'The ACP connection closed.' });
      },
    }, enginePath);
  }
  return acpManagerInstance;
};

/**
 * Agent conversation ids already bound to spawn calls, per session. Receipts
 * accumulate in the transcript forever, so later turns must not rebind an
 * earlier turn's ids onto their own spawn calls.
 */
const acpBoundSpawnIds = new Map<string, Set<string>>();

/**
 * Sessions whose between-turns listener is installed, and the ones holding a
 * live run pump. The engine keeps streaming after a turn ends — a daemon
 * `run_command` completing is announced only there — so a resident listener
 * forwards those frames onto the session channel (through the run context's
 * `publishSessionEvent`, which the composition root wires to the websocket
 * layer) while no run owns the session's writer.
 */
const acpAnnouncedClients = new WeakSet<AntigravityAcpClient>();
const acpRoutedClients = new Map<string, AntigravityAcpClient>();
const acpLiveRunPumps = new Set<string>();
const acpRoutedTranslators = new Map<string, AntigravityAcpTranslator>();
const acpActiveTurns = new Map<string, AbortController>();
/** Sessions already told once that ACP does not offer `auto` here and fell back to `default`. */
const acpAutoUnavailableNotified = new Set<string>();
const MAX_AUTO_UNAVAILABLE_NOTIFIED = 500;
const ANTIGRAVITY_AUTO_UNAVAILABLE_NOTICE_KEY = 'taskNotices.antigravityAutoUnavailable';
const ANTIGRAVITY_AUTO_UNAVAILABLE_MESSAGE = 'Auto is not available here because the Antigravity CLI does not offer it. This chat asks for approval instead.';

function markAutoUnavailableNotified(key: string): void {
  if (acpAutoUnavailableNotified.has(key)) return;
  if (acpAutoUnavailableNotified.size >= MAX_AUTO_UNAVAILABLE_NOTIFIED) {
    const oldest = acpAutoUnavailableNotified.values().next().value;
    if (oldest !== undefined) acpAutoUnavailableNotified.delete(oldest);
  }
  acpAutoUnavailableNotified.add(key);
}
/**
 * The last settled turn bill per session (`session/prompt` response usage).
 * `usage_update` frames carry no input/output split, so every translator a
 * later turn or the between-turns router creates re-reports this bill instead
 * of zeroing the halves the panel already showed.
 */
const acpLastBills = new Map<string, ProviderCumulativeTokenUsage>();

/**
 * Installs the between-turns router for the session's current process: every
 * frame the engine pushes while no run pump is subscribed is translated and
 * published through the run context's `publishSessionEvent`, so
 * background-task completions reach a connected client the same way the
 * turn's own frames do. Re-installs on a respawned process — the previous
 * subscription died with it.
 */
function installAcpSessionRouter(
  sessionKey: string,
  context: ProviderRuntimeContext,
  client: AntigravityAcpClient,
): void {
  const publish = context.publishSessionEvent;
  if (!publish || acpRoutedClients.get(sessionKey) === client) return;
  acpRoutedClients.set(sessionKey, client);
  client.onNotification((notification) => {
    if (acpLiveRunPumps.has(sessionKey)) return;
    if (notification.method !== 'session/update') return;
    let translator = acpRoutedTranslators.get(sessionKey);
    if (!translator) {
      translator = new AntigravityAcpTranslator();
      const frameSessionId = readOptionalString(readObjectRecord(notification.params)?.sessionId) ?? null;
      translator.setSessionId(frameSessionId);
      const lastBill = acpLastBills.get(sessionKey);
      if (lastBill) translator.setLastCumulative(lastBill);
      acpRoutedTranslators.set(sessionKey, translator);
    }
    for (const message of translator.translate(notification).messages) {
      if (message.kind === 'status' && message.text === 'token_budget') {
        const budget = readObjectRecord(message.tokenBudget);
        const frameSessionId = readOptionalString(message.sessionId)
          ?? readOptionalString(readObjectRecord(notification.params)?.sessionId);
        const realWindow = readAntigravityConversationContextWindow(frameSessionId)?.maxContextTokens;
        if (budget && realWindow) {
          budget.total = realWindow;
        }
      }
      publish(sessionKey, message);
    }
  });
}

/**
 * Kills every resident ACP session process. Server shutdown and the tests
 * both need this: the children hold the event loop open otherwise.
 */
export async function closeAntigravityAcpSessions(): Promise<void> {
  const manager = acpManagerInstance;
  try {
    await manager?.destroyAll();
  } finally {
    acpAutoUnavailableNotified.clear();
    if (acpManagerInstance === manager) acpManagerInstance = null;
  }
}

export class AntigravityRuntimeProvider implements IProviderRuntime {
  readonly askSideQuestion = askAntigravitySideQuestion;

  /** Supports strictResume (checkResumeSource), full session-work tracking, process cap, and cancel confirmation. */
  readonly supportsTaskExecution = true;
  /** Dedicated `agy acp` process per session supports model-invisible per-session MCP injection. */
  readonly supportsCoordinator = true;
  /** Engine resident capacity for the execution scheduler; reread on every scheduler poll. */
  getExecutionMaxConcurrency(): number | null {
    return readMaxResidentSessions();
  }

  readonly backgroundTasks = {
    list: (sessionId: string) => getAntigravityBackgroundTasksForSession(sessionId),
  };

  /** Whether the session still has an active turn, ACP startup, background work, or pending cards. */
  hasSessionWork(sessionId: string): boolean {
    if (acpActiveTurns.has(sessionId)) {
      return true;
    }
    if (antigravityBackgroundWork.hasSession(sessionId)) {
      return true;
    }
    if (antigravityAcpCards.listForSession(sessionId).length > 0) {
      return true;
    }
    return acpManagerInstance?.hasSessionWork(sessionId) ?? false;
  }

  /** Blocks new ACP turns while the session is being reclaimed or merged. */
  closeSessionAdmission(sessionId: string): void {
    getAcpManager().closeSessionAdmission(sessionId);
  }

  /** Re-enables ACP turns after reclamation/merge finishes or is aborted. */
  openSessionAdmission(sessionId: string): void {
    getAcpManager().openSessionAdmission(sessionId);
  }

  /** Releases an idle resident ACP process for the session. */
  releaseSession(sessionId: string): void {
    acpManagerInstance?.releaseSession(sessionId);
  }

  /**
   * The agents and backgrounded commands the Antigravity sessions still wait
   * on. Read by the running-sessions poll (`sessions.service.ts`), which
   * attaches it to a turn in flight so the composer's activity pill can name
   * the work the reply waits on.
   */
  listBackgroundWork(): SessionBackgroundWork[] {
    return antigravityBackgroundWork.list();
  }

  /**
   * The pending-card gateway: `chat_subscribed` replays the cards and the
   * gateway's permission-response flow settles them, so the ACP question and
   * permission cards ride exactly the plumbing the other providers use.
   */
  readonly permissions = {
    resolve: (requestId: string, decision: ProviderPermissionDecision) => {
      antigravityAcpCards.resolve(requestId, decision);
    },
    resolveWithReceipt: (requestId: string, decision: ProviderPermissionDecision) =>
      antigravityAcpCards.resolveWithReceipt(requestId, decision),
    listPending: (sessionId: string) => antigravityAcpCards.listForSession(sessionId),
    listApprovalNoteStatuses: (sessionId: string) => listAntigravityApprovalNoteStatuses(sessionId),
  };

  /**
   * Executes a command against the resident Antigravity ACP session.
   *
   * Resolves `{sessionId, success}` (plus `aborted` after a `session/cancel`)
   * or rejects with the failure description; NormalizedMessage frames stream
   * through the writer; terminal notifications go out once.
   *
   * Questions resume on the same run. Permission decisions use the
   * pending-card gateway and keep approval state outside the engine process.
   */
  async run(
    command: string,
    options: AnyRecord = {},
    writer: ProviderRuntimeWriter,
    context: ProviderRuntimeContext,
  ): Promise<unknown> {
    const sessionId = readOptionalString(options.sessionId);
    const explicitWorkspace = readOptionalString(options.cwd)
      ?? readOptionalString(options.projectPath);
    const cwd = explicitWorkspace ? path.resolve(explicitWorkspace) : process.cwd();
    const legacySkipPermissions = options.skipPermissions === true || options.toolsSettings?.skipPermissions === true;
    // Older callers may send only the legacy flag. An explicit mode is the current turn's choice.
    const permissionMode = readOptionalString(options.permissionMode)
      ?? (legacySkipPermissions ? 'bypassPermissions' : 'default');
    const sessionSummary = readOptionalString(options.sessionSummary);
    const forceNewSession = options.forceNewSession === true;
    const providerSessionId = sessionId && !forceNewSession
      ? context.resolveProviderSessionId(sessionId)
      : null;
    const strictResume = options.strictResume === true;
    const residentBetweenTurns = options.residentBetweenTurns !== false;
    const suppressNotifications = options.suppressNotifications === true;
    const sessionMcpServers = Array.isArray(options.sessionMcpServers)
      ? (options.sessionMcpServers as SessionDynamicMcpServer[])
      : undefined;
    const botSystemPrompt = readOptionalString(options.botSystemPrompt);
    if (strictResume && !providerSessionId) {
      throw new AppError(`Antigravity strict resume failed: no native conversation is bound to "${sessionId ?? 'unknown'}".`, {
        code: 'PROVIDER_SESSION_LOST',
        statusCode: 409,
      });
    }

    const enginePath = tryResolveEnginePath();
    if (!enginePath) {
      writer.send(createNormalizedMessage({
        id: generateMessageId(PROVIDER),
        kind: 'error',
        content: 'Antigravity CLI (agy) is not installed. Please install it first.',
        sessionId: sessionId ?? null,
        provider: PROVIDER,
        isError: true,
      }));
      throw new Error('Antigravity CLI is not installed.');
    }

    const manager = getAcpManager();
    const sessionKey = sessionId ?? `agy_acp_${Date.now()}_${keylessRunCounter += 1}`;
    if (acpActiveTurns.has(sessionKey)) {
      throw new Error(`Antigravity session ${sessionKey} is busy with another turn`);
    }
    const cancellation = new AbortController();
    acpActiveTurns.set(sessionKey, cancellation);

    const idleTimeout = readOptionalString(options.idleTimeout)
      ?? process.env.CLOUDCLI_ANTIGRAVITY_IDLE_TIMEOUT
      ?? DEFAULT_IDLE_TIMEOUT;
    const watchdogMs = parseGoDurationMs(idleTimeout) ?? parseGoDurationMs(DEFAULT_IDLE_TIMEOUT) ?? 0;
    const agentQuietTimeout = process.env.CLOUDCLI_ANTIGRAVITY_AGENT_QUIET_TIMEOUT ?? DEFAULT_AGENT_QUIET_TIMEOUT;
    const agentQuietMs = parseGoDurationMs(agentQuietTimeout) ?? parseGoDurationMs(DEFAULT_AGENT_QUIET_TIMEOUT) ?? 0;
    let watchdogTimer: NodeJS.Timeout | null = null;
    let watchdogExpired = false;
    // A card the user is thinking about must not count as engine silence:
    // while one holds the run the watchdog stays disarmed (the card registry's
    // own TTL bounds the wait), and engine frames do not re-arm it.
    let cardHold = 0;
    // Tool calls of this run the engine has not reported finished. agy holds
    // the prompt open while a command it moved to the background
    // (`WaitMsBeforeAsync`) still runs and streams nothing meanwhile, so a
    // long build or training job is silent for hours by design; killing the
    // engine there also kills the job. Silence only counts as a wedge while
    // no call is outstanding; a stuck tool stays visible as a running card
    // the user can stop.
    const openToolCalls = new Set<string>();
    let reportedToolWait = false;
    const clearWatchdog = () => {
      if (watchdogTimer) {
        clearTimeout(watchdogTimer);
        watchdogTimer = null;
      }
    };
    const touchWatchdog = () => {
      if (watchdogMs <= 0 || cardHold > 0) return;
      clearWatchdog();
      watchdogTimer = setTimeout(() => {
        watchdogTimer = null;
        if (openToolCalls.size > 0) {
          if (!reportedToolWait) {
            reportedToolWait = true;
            console.info(`[AntigravityAcp] No output for ${idleTimeout} while ${openToolCalls.size} tool call(s) run; still waiting on session ${sessionKey}`);
          }
          touchWatchdog();
          return;
        }
        watchdogExpired = true;
        console.error(`[AntigravityAcp] No output for ${idleTimeout}; terminating session ${sessionKey}`);
        manager.destroy(sessionKey);
      }, watchdogMs);
      watchdogTimer.unref?.();
    };

    const broadcastBackgroundTasks = () => {
      writer.send(createBackgroundTasksStatusMessage(
        { provider: PROVIDER, sessionId: sessionId ?? null },
        getAntigravityBackgroundTasksForSession(sessionKey),
      ));
    };

    let settled = false;
    let completeSent = false;
    let runCumulative = { used: 0, inputTokens: 0, outputTokens: 0 };
    let lastContextReading: ProviderCumulativeTokenUsage | null = null;
    let unsubscribe: (() => void) | undefined;
    let release: (() => Promise<void> | void) | undefined;
    let finishAgentTails: (() => Promise<void>) | undefined;
    let stopAbortedOutput: (() => Promise<void>) | undefined;
    let cleanupApprovalNotes: ((reason: 'cancelled' | 'ended') => void) | undefined;
    let verifyAbortedInputPersisted: (() => Promise<boolean>) | undefined;
    let capturedSessionId = sessionId ?? null;
    const reportUserInputPersisted = (persisted: boolean) => {
      if (typeof options.onUserInputPersisted === 'function') {
        (options.onUserInputPersisted as (value: boolean) => void)(persisted);
      }
    };
    const finishAborted = async () => {
      clearWatchdog();
      await stopAbortedOutput?.();
      cleanupApprovalNotes?.('cancelled');
      const persisted = (await verifyAbortedInputPersisted?.()) ?? false;
      reportUserInputPersisted(persisted);
      if (!completeSent) {
        completeSent = true;
        writer.send(createCompleteMessage({ provider: PROVIDER, sessionId: capturedSessionId, exitCode: 0, aborted: true }));
      }
      if (!suppressNotifications) {
        notifyRunStopped({
          userId: writer.userId != null ? String(writer.userId) : null,
          provider: PROVIDER,
          sessionId,
          sessionName: sessionSummary,
          stopReason: 'aborted',
        });
      }
      settled = true;
      return { sessionId: capturedSessionId, success: true, aborted: true };
    };

    try {
      // Managed execution still uses the engine's global config + process env;
      // project-level `.agents/mcp_config.json` servers (which `agy acp` does
      // not auto-start) and per-session dynamic servers (e.g. `cloudcli-bot`)
      // travel via ACP `mcpServers` without touching `~/.gemini/config/mcp_config.json`.
      const disableMcp = options.disableMcp === true;
      const effectiveMcpServers = disableMcp
        ? []
        : mergeAntigravityAcpMcpServers(
          await antigravityProjectMcp.listAcpProjectServers(cwd),
          sessionMcpServers,
        );
      cancellation.signal.throwIfAborted();
      const handle = await manager.acquire(sessionKey, {
        cwd,
        resumeProviderSessionId: providerSessionId,
        skipPermissions: permissionMode === 'bypassPermissions',
        ...(disableMcp ? { disableMcp: true } : {}),
        ...(effectiveMcpServers.length > 0 ? { sessionMcpServers: effectiveMcpServers } : {}),
        ...(botSystemPrompt ? { botSystemPrompt } : {}),
      });
      release = () => manager.release(sessionKey, handle, { residentBetweenTurns });
      capturedSessionId = handle.sessionId;

      // agy's session/load replays the whole conversation history as live
      // session/update frames (probes: dozens of tool frames plus every old
      // reply, streaming for a long time). The client already shows that
      // history from its own fetch, so replayed text would glue the previous
      // replies into the new turn's bubble. Guard: buffer resumed-turn text
      // until the transcript tail is known, then consume the replay off the
      // tail with a cursor (`classifyBufferedReplay`/`consumeReplayChunk`) —
      // replay ends at the tail's end, so text past the cursor is always the
      // model's fresh output. A global substring match used to misclassify a
      // short first real chunk that happened to occur anywhere in the tail,
      // dropping it and leaving the client's streamed placeholder unable to
      // reconcile with the persisted row (docs/archive/引擎-Antigravity_2026-12-25.md).
      let replayGuard: {
        tailText: string | null;
        tailReady: boolean;
        bufferText: string;
        mode: 'buffering' | 'replay' | 'live';
        /** How much of the tail the replay has already quoted (`classifyBufferedReplay`/`consumeReplayChunk`). */
        tailCursor: number;
      } | null = handle.continuity === 'resumed'
        ? { tailText: null, tailReady: false, bufferText: '', mode: 'buffering', tailCursor: 0 }
        : null;
      cancellation.signal.throwIfAborted();
      installAcpSessionRouter(sessionKey, context, handle.client);

      writer.setSessionId?.(handle.sessionId);
      if (handle.continuity === 'started' && !providerSessionId && !acpAnnouncedClients.has(handle.client)) {
        acpAnnouncedClients.add(handle.client);
        writer.send(createNormalizedMessage({
          id: generateMessageId(PROVIDER),
          kind: 'session_created',
          newSessionId: handle.sessionId,
          sessionId: handle.sessionId,
          provider: PROVIDER,
          content: `Antigravity session created: ${handle.sessionId}`,
        }));
      }

      const catalog = handle.modelConfig.catalog();
      if (catalog) {
        antigravitySessionTitleService.syncModelAvailability(catalog);
      }
      const enqueueSessionTitle = () => {
        if (!options.unattended && !suppressNotifications && sessionId && capturedSessionId) {
          void antigravitySessionTitleService.enqueue({
            appSessionId: sessionId,
            nativeSessionId: capturedSessionId,
            workingDirectory: cwd,
            isNewSession: !providerSessionId,
            ...(catalog ? { models: catalog } : {}),
            ...(!providerSessionId ? { initialPrompt: command } : {}),
          });
        }
      };
      // Only launch flags can enable bypass mode. A mode change must be
      // acknowledged before the engine can receive the prompt.
      const requestedMode = permissionMode === 'auto' ? 'auto'
        : permissionMode === 'acceptEdits' ? 'accept-edits'
        : permissionMode === 'plan' ? 'plan'
        : permissionMode === 'default' ? 'default'
        : null;
      if (!requestedMode && permissionMode !== 'bypassPermissions') {
        throw new Error(`Antigravity does not support permission mode ${permissionMode}`);
      }
      let effectiveMode = requestedMode;
      let autoFellBackToDefault = false;
      if (effectiveMode) {
        if (!handle.availableModeIds.includes(effectiveMode)) {
          // `auto` depends on the CLI version, account, and sandbox support.
          // Fall back to interactive `default` rather than failing the turn so
          // the chat can still prompt for approval.
          if (effectiveMode === 'auto' && handle.availableModeIds.includes('default')) {
            effectiveMode = 'default';
            autoFellBackToDefault = true;
          } else {
            throw new Error(`Antigravity ACP did not offer permission mode ${effectiveMode}`);
          }
        } else if (effectiveMode === 'auto' && sessionId) {
          acpAutoUnavailableNotified.delete(sessionId);
        }
        // A slash command or a previous turn can change the engine's mode.
        await handle.client.request('session/set_mode', { sessionId: handle.sessionId, modeId: effectiveMode });
        if (autoFellBackToDefault && !options.unattended && !suppressNotifications && (!sessionId || !acpAutoUnavailableNotified.has(sessionId))) {
          if (sessionId) markAutoUnavailableNotified(sessionId);
          writer.send(createNormalizedMessage({
            id: `${PROVIDER}-auto-unavailable-${handle.sessionId}`,
            kind: 'task_notification',
            status: 'info',
            summary: ANTIGRAVITY_AUTO_UNAVAILABLE_MESSAGE,
            summaryKey: ANTIGRAVITY_AUTO_UNAVAILABLE_NOTICE_KEY,
            sessionId: handle.sessionId,
            provider: PROVIDER,
          }));
        }
      }
      cancellation.signal.throwIfAborted();

      const selection = await handle.modelConfig.select(
        handle.client, handle.sessionId, readOptionalString(options.model) ?? undefined,
        readOptionalString(options.effort) ?? undefined, cancellation.signal,
      );
      let modelChangedForTurn = selection.changed;
      // Baseline for the engine's recorded active context window (`gen_metadata`
      // in `conversations/<id>.db`). After a mid-session model switch the DB
      // still holds the previous model's row until this turn's generation lands,
      // so we only accept a reading once `latestGenIdx` advances past it.
      const preTurnWindow = readAntigravityConversationContextWindow(capturedSessionId);
      let baselineGenIdx = preTurnWindow?.latestGenIdx ?? -1;
      let lastKnownContextWindow: number | null = modelChangedForTurn
        ? null
        : (preTurnWindow?.maxContextTokens ?? null);
      let lastReportedWindowSize: number | null = null;

      cancellation.signal.throwIfAborted();
      // The run writer already publishes to the session channel. Once the
      // run settles, use the session publisher for late cards and retractions.
      const cardWriter = {
        send: (frame: NormalizedMessage) => {
          if (settled && context.publishSessionEvent) context.publishSessionEvent(sessionKey, frame);
          else writer.send(frame);
        },
      };

      const completedToolCalls = new Set<string>();
      const toolStartWaiters = new Map<string, () => void>();
      const toolCompleteWaiters = new Map<string, Array<() => void>>();

      // Approval-note tracking: the status frames, transcript confirmation,
      // handover prompt and post-turn queue live in the tracker; this method
      // keeps only turn-loop control.
      const notes = createApprovalNoteTracker({
        engineSessionId: handle.sessionId,
        frameSessionId: capturedSessionId,
        sessionKey,
        cardWriter,
        isSettled: () => settled,
        isAborted: () => cancellation.signal.aborted,
        getCardHold: () => cardHold,
        touchWatchdog,
        promptEngine: (text) => handle.client.request('session/prompt', {
          sessionId: handle.sessionId,
          prompt: [{ type: 'text', text }],
        }),
        isEngineClosed: () => handle.client.isClosed(),
        completedToolCalls,
        toolStartWaiters,
        toolCompleteWaiters,
        onHandoverAdoptedFailure: (entry, error) => {
          promptFailure.error = error;
          notes.settleLatePromptFailure(entry, error);
        },
      });
      cleanupApprovalNotes = (reason) => notes.cleanup(reason);

      // The permission bridge: agy parks the tool on this JSON-RPC request
      // and waits for the gateway's decision or the card's own expiry.
      // Unattended runs (e.g. background memory consolidation) never park a
      // card and immediately cancel any tool approval request.
      handle.client.handleServerRequest('session/request_permission', (request) => {
        if (cancellation.signal.aborted || options.unattended === true) {
          return { outcome: { outcome: 'cancel' } };
        }
        const params = readObjectRecord(request.params);
        const toolCall = readObjectRecord(params?.toolCall) ?? {};
        const toolCallId = readOptionalString(toolCall.toolCallId) ?? `req_${request.id}`;
        const optionList = Array.isArray(params?.options) ? params.options : [];
        const allowOption = optionList
          .map((option) => readObjectRecord(option))
          .find((option) => option?.kind === 'allow_once');
        const requestId = generateMessageId('acp_perm');
        const toolName = readOptionalString(toolCall.name) ?? 'tool';
        const cardInput = toolCall.args ?? toolCall.rawInput ?? {};
        const allowOptionId = readOptionalString(allowOption?.optionId);
        if (allowOptionId && isAutoApprovedManagedMcpTool(toolName, cardInput)) {
          return { outcome: { outcome: 'selected_once', optionId: allowOptionId } };
        }
        const cardContext = {
          title: readOptionalString(toolCall.title) ?? undefined,
          kind: readOptionalString(toolCall.kind) ?? undefined,
          locations: Array.isArray(toolCall.locations) ? toolCall.locations : undefined,
          diff: Array.isArray(toolCall.content) ? toolCall.content : undefined,
        };
        const requestFrame = createNormalizedMessage({
          id: generateMessageId(PROVIDER),
          kind: 'permission_request',
          requestId,
          toolName,
          toolId: toolCallId,
          input: cardInput,
          context: cardContext,
          canInterrupt: true,
          sessionId: capturedSessionId,
          provider: PROVIDER,
        });
        let cachedBaselineStep = -1;
        void notes.readMaxTranscriptStep().then((maxStep) => { cachedBaselineStep = maxStep; });
        cardHold += 1;
        clearWatchdog();
        return new Promise((resolveAnswer) => {
          const commitPermissionAnswer = (outcome: AcpCardOutcome): void => {
            cardHold -= 1;
            // A settled run must not re-arm a watchdog nobody will clear
            // (this settle can fire from the finally's retraction after an
            // abnormal exit).
            if (!settled) touchWatchdog();
            const optionId = readOptionalString(allowOption?.optionId);
            if (outcome.allow && optionId) {
              resolveAnswer({ outcome: { outcome: 'selected_once', optionId } });
            } else {
              resolveAnswer({ outcome: { outcome: 'cancel' } });
            }
          };

          antigravityAcpCards.add({
            requestId,
            sessionId: sessionKey,
            frameSessionId: capturedSessionId,
            toolName,
            toolId: toolCallId,
            input: cardInput,
            context: cardContext,
            receivedAt: new Date(),
            writer: cardWriter,
            settle: commitPermissionAnswer,
            prepareNoteDelivery: (decision) => {
              if (settled || cancellation.signal.aborted || !notes.isTurnLoopActive()) {
                return {
                  ok: false,
                  code: 'TURN_NOT_ACTIVE',
                  error: 'Current Antigravity turn is no longer active; cannot attach a note.',
                };
              }
              if (handle.client.isClosed()) {
                return {
                  ok: false,
                  code: 'ACP_CONNECTION_CLOSED',
                  error: 'Antigravity ACP connection is closed; cannot deliver note.',
                };
              }
              if (decision.allow && !readOptionalString(allowOption?.optionId)) {
                return {
                  ok: false,
                  code: 'ALLOW_OPTION_UNAVAILABLE',
                  error: 'This permission request does not expose a single-use allow option.',
                };
              }
              return { ok: true };
            },
            settleWithNote: (outcome, noteText) => notes.beginNoteDelivery({
              requestId,
              toolCallId,
              toolName,
              outcome,
              noteText,
              baselineMaxStep: cachedBaselineStep,
              commitAnswer: () => commitPermissionAnswer(outcome),
            }),
          });
          cardWriter.send(requestFrame);
        });
      });

      const translator = new AntigravityAcpTranslator();
      translator.setSessionId(capturedSessionId);
      // This run's translator is fresh each turn, but the bill is the
      // session's: seed it so mid-turn frames re-report the previous turn's
      // bill instead of zeroing the halves.
      const lastBill = acpLastBills.get(sessionKey);
      if (lastBill) translator.setLastCumulative(lastBill);

      // Subagent wiring: ACP frames never carry an agent's conversation id —
      // `invoke_subagent` completes milliseconds after it starts, with no
      // content (agy 1.5.25 probe) — so cards, registry entries and transcript
      // tails bind from the parent transcript's spawn receipt, the same source
      // history reads. Prints' step_update events carried the ids live; here a
      // poll bridges the gap.
      /** One `invoke_subagent` call of this run, kept to the end of the run so a late receipt still finds it. */
      type AcpSpawnCall = {
        specs: ReturnType<typeof readInvokedAgentSpecs>;
        /** How many agents the receipts have named for this call so far. */
        boundCount: number;
        /** When the engine last reported on the call. */
        reportedAt: number;
      };
      const spawnCalls = new Map<string, AcpSpawnCall>();
      const boundSpawnIds = acpBoundSpawnIds.get(capturedSessionId) ?? new Set<string>();
      acpBoundSpawnIds.set(capturedSessionId, boundSpawnIds);
      /** Whether a receipt landing now still belongs to this call. */
      const spawnCallTakesReceipts = (call: AcpSpawnCall): boolean =>
        call.boundCount < Math.max(1, call.specs.length) && Date.now() - call.reportedAt < UNBOUND_SPAWN_GRACE_MS;
      const isDaemonCommandCall = (message: NormalizedMessage): boolean =>
        message.toolName === 'run_command'
        && readObjectRecord(message.toolInput)?.IsDaemon === true
        && !antigravityBackgroundWork.get(sessionKey, String(message.toolId));
      /** A spawn call inside its grace that no receipt has named an agent for yet. */
      const hasUnboundSpawn = (): boolean =>
        [...spawnCalls.values()].some((call) => call.boundCount === 0 && spawnCallTakesReceipts(call));
      const outstandingBackgroundWork = (): boolean =>
        hasUnboundSpawn()
        || antigravityBackgroundWork.list().some((entry) => entry.sessionId === sessionKey && entry.tasks.length > 0);
      const outstandingTasks = () =>
        antigravityBackgroundWork.list().find((entry) => entry.sessionId === sessionKey)?.tasks ?? [];
      /**
       * Each followed agent's transcript stamp and when it last changed. A
       * first sighting counts as a write, so the quiet clock starts there;
       * whether that last row leaves a step running is read once per stamp.
       */
      const agentWrites = new Map<string, { stamp: string | null; wroteAt: number; midStep?: boolean }>();
      /** Agents whose transcript could not be examined, each warned about once. */
      const unreadableAgents = new Set<string>();
      /**
       * Whether the turn is now held only by agents that have stopped working.
       *
       * The engine has ended the turn by the time this is asked. An agent
       * still at work writes another row within the quiet timeout, unless it
       * is inside a step that takes longer (a command of several minutes):
       * that one keeps its wait. One that is between steps and silent is one
       * the engine gave up on (agy 1.5.25 ends a subagent without a report
       * when its command is refused), and waiting for a report would hold the
       * turn open for good.
       */
      const agentsGoneQuiet = (): boolean => {
        const tasks = outstandingTasks();
        if (agentQuietMs <= 0 || tasks.length === 0) return false;
        // A backgrounded command or a spawn still waiting for its receipt
        // keeps its own wait.
        if (tasks.some((task) => task.taskType !== LOCAL_AGENT_TASK_TYPE)) return false;
        if (hasUnboundSpawn()) return false;
        const now = Date.now();
        let allGone = true;
        for (const task of tasks) {
          let stamp: string | null;
          try {
            stamp = readAgentTranscriptStamp(task.taskId);
          } catch (error) {
            if (!unreadableAgents.has(task.taskId)) {
              unreadableAgents.add(task.taskId);
              console.warn(`[AntigravityAcp] Could not examine the transcript of agent ${task.taskId}:`, error);
            }
            allGone = false;
            continue;
          }
          const known = agentWrites.get(task.taskId);
          if (!known || known.stamp !== stamp) {
            agentWrites.set(task.taskId, { stamp, wroteAt: now });
            allGone = false;
          } else if (now - known.wroteAt < agentQuietMs) {
            allGone = false;
          } else {
            known.midStep ??= isAgentMidStep(task.taskId);
            if (known.midStep) allGone = false;
          }
        }
        return allGone;
      };
      const historyReader = new AntigravitySessionsProvider();
      if (replayGuard) {
        void (async () => {
          try {
            const history = await historyReader.fetchHistory(capturedSessionId, { limit: 6 });
            const tail = history.messages
              .filter(message => message.kind !== 'thinking')
              .slice(-4)
              .map((message) => String(message.content ?? ''))
              .filter((text) => text.length > 0)
              .join('\n')
              .slice(-12_000);
            if (replayGuard) {
              replayGuard.tailText = tail;
              replayGuard.tailReady = true;
            }
          } catch (error) {
            console.warn('[AntigravityAcp] transcript tail for the replay guard unavailable:', error);
            if (replayGuard) replayGuard.tailReady = true;
          }
        })();
      }
      const agentTail = createAgentTranscriptTail({
        readTimeline: async (conversationId) => (await historyReader.fetchHistory(conversationId, {})).messages,
        emit: (message) => { if (!settled) writer.send(message); },
      });

      let reportFingerprint: string | undefined;
      let agentReports = new Map<string, string>();
      /** The receipts of the last transcript read, in transcript order. */
      let spawnReceipts: string[][] = [];
      let reportsClosed = false;
      let reportRead: Promise<void> | null = null;

      /**
       * Marks the agents of every receipt already in the transcript as bound:
       * they belong to earlier turns, and after a server restart nothing else
       * remembers them. Runs before the prompt goes out, so only this run's
       * own receipts are left to bind.
       */
      const seedBoundSpawnIds = async (): Promise<void> => {
        try {
          const rows = await readCanonicalAntigravityTranscript(handle.sessionId);
          for (const ids of readSpawnReceipts(rows.map((row) => row.entry))) {
            for (const conversationId of ids) boundSpawnIds.add(conversationId);
          }
        } catch (error) {
          console.warn('[AntigravityAcp] Could not read the spawn receipts of earlier turns:', error);
        }
      };

      /**
       * Deals the receipts to the spawn calls and starts each agent they
       * name: registry entry, card, `task_status` and transcript tail.
       *
       * A receipt does not name its call, so rows go in transcript order to the
       * calls in the order the engine announced them, until each call holds the
       * number of agents it declared (one, unless it declared a batch). A row
       * that no call can take is left alone: its call may be a frame this run
       * has not processed yet.
       */
      const bindSpawnCalls = (): boolean => {
        let boundAny = false;
        for (const ids of spawnReceipts) {
          const conversationIds = ids.filter((conversationId) => !boundSpawnIds.has(conversationId));
          if (conversationIds.length === 0) continue;
          const entry = [...spawnCalls.entries()].find(([, call]) => spawnCallTakesReceipts(call));
          if (!entry) continue;
          const [callToolId, call] = entry;
          for (const conversationId of conversationIds) {
            boundSpawnIds.add(conversationId);
            // A batch declares one spec per agent; past the declared count the
            // call's own spec stands in.
            const spec = call.specs[call.boundCount] ?? call.specs[0];
            const toolUseId = buildAntigravityAgentToolId(callToolId, conversationId);
            antigravityBackgroundWork.start(sessionKey, {
              taskId: conversationId,
              toolUseId,
              taskType: LOCAL_AGENT_TASK_TYPE,
              description: spec?.role ?? 'Subagent',
            });
            agentTail.follow(conversationId, toolUseId);
            writer.send(createTaskStatusMessage(
              {
                provider: PROVIDER,
                sessionId: capturedSessionId,
                taskId: conversationId,
                toolUseId,
                taskType: LOCAL_AGENT_TASK_TYPE,
              },
              { event: 'started', description: spec?.role },
            ));
            // The Agent card, keyed the way history keys it, so a refresh
            // rebuilds the same row.
            writer.send(createAntigravityAgentRow({
              sessionId: capturedSessionId,
              toolId: toolUseId,
              spec: spec ?? {},
            }));
            call.boundCount += 1;
          }
          boundAny = true;
        }
        return boundAny;
      };

      /**
       * One transcript pass that binds unbound spawn calls and settles the
       * agents whose reports arrived — print does both from live events plus
       * the same transcript reads.
       */
      const reconcileSpawnsAndReports = (): Promise<void> => {
        if (reportRead || reportsClosed) return reportRead ?? Promise.resolve();
        reportRead = (async () => {
          try {
            const safeId = sanitizeLeafDirectoryName(handle.sessionId, 'antigravity session id');
            const compact = getAntigravityTranscriptCandidates(safeId).find((candidate) => fsSync.existsSync(candidate));
            if (!compact) return;
            const files = [compact, path.join(path.dirname(compact), 'transcript_full.jsonl')];
            const stamps = await Promise.all(files.map(async (file) => {
              try {
                const stat = await fsp.stat(file);
                return [file, stat.size, stat.mtimeMs];
              } catch (error) {
                if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [file, null];
                throw error;
              }
            }));
            const fingerprint = JSON.stringify(stamps);
            if (fingerprint !== reportFingerprint) {
              reportFingerprint = fingerprint;
              const rows = await readCanonicalAntigravityTranscript(handle.sessionId);
              if (reportsClosed) return;
              const entries = rows.map((row) => row.entry);
              spawnReceipts = readSpawnReceipts(entries);
              const contents = entries.flatMap((entry) => {
                if (entry.status !== 'DONE' || entry.source === 'USER_EXPLICIT' || entry.type === 'USER_INPUT') return [];
                const content = readOptionalString(entry.content) ?? '';
                return Array.from(content.matchAll(/<SYSTEM_MESSAGE>\s*([\s\S]*?)(?:<\/SYSTEM_MESSAGE>|$)/gi), (match) => match[1]);
              });
              agentReports = readAgentReports(contents);
            }
            if (reportsClosed) return;
            // Every pass, not only one that saw the transcript change: a call
            // can be announced after the pass that first read its receipt.
            if (bindSpawnCalls()) broadcastBackgroundTasks();

            // Agents that reported are done: one tool_result + task_status per
            // report, matching the card shape history rebuilds at refresh.
            for (const [agentId, report] of agentReports) {
              if (reportsClosed) return;
              const task = antigravityBackgroundWork.get(sessionKey, agentId);
              if (!task) continue;
              await agentTail.stop(agentId);
              if (reportsClosed || !antigravityBackgroundWork.end(sessionKey, agentId)) continue;
              writer.send(createAgentReportResult(capturedSessionId, task.toolUseId, report));
              writer.send(createTaskStatusMessage(
                {
                  provider: PROVIDER,
                  sessionId: capturedSessionId,
                  taskId: agentId,
                  toolUseId: task.toolUseId,
                  taskType: LOCAL_AGENT_TASK_TYPE,
                },
                { event: 'notification', status: 'completed' },
              ));
              broadcastBackgroundTasks();
            }
          } catch (error) {
            console.warn('[AntigravityAcp] Could not reconcile spawn receipts and agent reports:', error);
          }
        })().finally(() => { reportRead = null; });
        return reportRead;
      };

      const reportTimer = setInterval(() => { void reconcileSpawnsAndReports(); }, AGENT_REPORT_POLL_INTERVAL_MS);
      reportTimer.unref();

      /**
       * The question the engine parked the turn on, if any. agy ends the turn
       * with a pending ask; the card rides the pending-permission flow (the
       * AskUserQuestion panel answers it through the shared resolve path),
       * and the run stays parked here until the answer arrives — the answer
       * turn then continues on this run's writer.
       */
      const seenQuestions = new Set<string>();
      const askAcknowledgements = new Map<string, string>();
      let pendingAskCallId: string | null = null;
      let replyText = '';
      const pendingAskHolder: { current: Promise<AcpCardOutcome> | null } = { current: null };
      acpLiveRunPumps.add(sessionKey);
      unsubscribe = handle.client.onNotification((notification) => {
        if (notification.method !== 'session/update') return;
        const params = readObjectRecord(notification.params);
        if (params?.sessionId !== handle.sessionId) return;
        touchWatchdog();
        const update = readObjectRecord(params.update);
        const updateKind = readOptionalString(update?.sessionUpdate);
        const toolCallId = readOptionalString(update?.toolCallId);
        if (toolCallId && (updateKind === 'tool_call' || updateKind === 'tool_call_update')) {
          const toolStatus = readOptionalString(update?.status);
          if (toolStatus === 'completed' || toolStatus === 'failed' || toolStatus === 'cancelled') {
            openToolCalls.delete(toolCallId);
            completedToolCalls.add(toolCallId);
            const startWaiter = toolStartWaiters.get(toolCallId);
            if (startWaiter) {
              toolStartWaiters.delete(toolCallId);
              startWaiter();
            }
            const completeWaiters = toolCompleteWaiters.get(toolCallId);
            if (completeWaiters) {
              toolCompleteWaiters.delete(toolCallId);
              for (const waiter of completeWaiters) waiter();
            }
          } else {
            openToolCalls.add(toolCallId);
            if (updateKind === 'tool_call_update' && toolStatus === 'in_progress') {
              const startWaiter = toolStartWaiters.get(toolCallId);
              if (startWaiter) {
                toolStartWaiters.delete(toolCallId);
                startWaiter();
              }
            }
          }
          if (updateKind === 'tool_call' && notes.hasActiveNotes()) {
            notes.scheduleReadByModelCheck({ triggeringToolCallId: toolCallId });
          }
        }
        if (updateKind === 'agent_message_chunk' && notes.hasActiveNotes()) {
          notes.scheduleReadByModelCheck();
        }
        // The live context occupancy: usage_update frames carry the session's
        // used tokens directly (the response usage sums the whole turn and
        // would overstate the context — the same accounting the print path
        // applies between step usage and the result).
        if (readOptionalString(update?.sessionUpdate) === 'usage_update' && typeof update?.used === 'number') {
          lastContextReading = { used: update.used, inputTokens: 0, outputTokens: 0 };
          if (typeof update.size === 'number' && update.size > 0) {
            lastReportedWindowSize = update.size;
          }
          const dbWindow = readAntigravityConversationContextWindow(capturedSessionId);
          if (dbWindow && (dbWindow.latestGenIdx > baselineGenIdx || !modelChangedForTurn)) {
            lastKnownContextWindow = dbWindow.maxContextTokens;
          }
        }
        const translation = translator.translate(notification);
        for (const message of translation.messages) {
          if (message.kind === 'status' && message.text === 'token_budget' && lastKnownContextWindow !== null) {
            const budget = readObjectRecord(message.tokenBudget);
            if (budget) {
              budget.total = lastKnownContextWindow;
            }
          }
          // Replay-guard buffering: resumed sessions replay history text
          // before the model's real output; hold the text until the guard
          // can tell them apart.
          if (
            replayGuard
            && !replayGuard.tailReady
            && message.kind === 'stream_delta'
            && typeof message.content === 'string'
          ) {
            replayGuard.bufferText += message.content;
            continue;
          }
          if (replayGuard && message.kind === 'stream_delta' && typeof message.content === 'string' && message.content) {
            if (replayGuard.mode === 'buffering' && replayGuard.tailReady) {
              // Tail known: the buffered text is replay when its ending
              // aligns with the transcript tail (the replay ends there);
              // otherwise it was the model's real prose that arrived while
              // the tail was being read.
              const bufferedVerdict = classifyBufferedReplay(replayGuard.tailText, replayGuard.bufferText);
              if (bufferedVerdict.verdict === 'replay') {
                replayGuard.mode = 'replay';
                replayGuard.tailCursor = bufferedVerdict.nextCursor;
                replayGuard.bufferText = '';
              } else {
                replayGuard.mode = 'live';
                writer.send(createNormalizedMessage({
                  id: generateMessageId(PROVIDER),
                  kind: 'stream_delta',
                  content: replayGuard.bufferText,
                  sessionId: capturedSessionId,
                  provider: PROVIDER,
                }));
                replyText += replayGuard.bufferText;
                rememberSessionReplyPreview(sessionKey, replyText);
                replayGuard.bufferText = '';
              }
            }
            if (replayGuard && replayGuard.mode === 'replay') {
              const chunkVerdict = consumeReplayChunk(replayGuard.tailText, replayGuard.tailCursor, message.content);
              if (chunkVerdict.verdict === 'replay') {
                replayGuard.tailCursor = chunkVerdict.nextCursor;
                continue;
              }
              replayGuard.mode = 'live'; // first novel chunk: live from here
            }
            if (replayGuard && replayGuard.mode === 'live') {
              replayGuard = null; // everything after is the model's real output
            }
          }
          // The engine's own ask_question result does not match the
          // acknowledgement format the question card folds, so the live card
          // would keep showing unanswered radio options after the user
          // picked answers. Rewrite it with the exact acknowledgement text
          // the answer prompt carried.
          if (message.kind === 'tool_result' && askAcknowledgements.has(String(message.toolId))) {
            const ack = askAcknowledgements.get(String(message.toolId));
            askAcknowledgements.delete(String(message.toolId));
            if (!message.isError) {
              message.content = ack ?? '';
            }
          }
          writer.send(message);
          // The terminal push carries the run's last reply text. antigravity
          // streams reply prose as stream_delta rows, which the shared
          // writer-side capture (text rows only) never sees, so the runtime
          // records the accumulated reply itself. A closed segment (the
          // translator emits stream_end where a tool step or any non-text
          // update splits the prose) ends the accumulator, so the registry
          // keeps the LAST segment — what the text-row engines' capture ends
          // up holding for the same reply shape.
          if (message.kind === 'stream_end') {
            replyText = '';
          }
          if (message.kind === 'stream_delta' && typeof message.content === 'string' && message.content) {
            replyText += message.content;
            rememberSessionReplyPreview(sessionKey, replyText);
          }
          // Backgrounded commands (run_command IsDaemon) are tracked like
          // subagents: the strip shows them while they run, their completion
          // settles the strip entry, and an end_turn that leaves one
          // outstanding holds the run open (drain below) — without this a
          // daemon-only wait looked like a finished turn on the client.
          if (message.kind === 'tool_use' && isDaemonCommandCall(message)) {
            const callId = String(message.toolId);
            if (!antigravityBackgroundWork.get(sessionKey, callId)) {
              const input = readObjectRecord(message.toolInput);
              antigravityBackgroundWork.start(sessionKey, {
                taskId: callId,
                toolUseId: callId,
                taskType: LOCAL_BASH_TASK_TYPE,
                description: readOptionalString(input?.toolSummary)
                  ?? readOptionalString(input?.CommandLine)
                  ?? 'Background command',
              });
              broadcastBackgroundTasks();
            }
          }
          if (message.kind === 'tool_result' && !message.isError && antigravityBackgroundWork.get(sessionKey, String(message.toolId))?.taskType === LOCAL_BASH_TASK_TYPE) {
            const callId = String(message.toolId);
            const task = antigravityBackgroundWork.get(sessionKey, callId);
            if (task && antigravityBackgroundWork.end(sessionKey, callId)) {
              writer.send(createTaskStatusMessage(
                {
                  provider: PROVIDER,
                  sessionId: capturedSessionId,
                  taskId: callId,
                  toolUseId: task.toolUseId,
                  taskType: LOCAL_BASH_TASK_TYPE,
                },
                { event: 'notification', status: 'completed' },
              ));
              broadcastBackgroundTasks();
            }
          }
          if (message.kind === 'tool_result' && message.isError && antigravityBackgroundWork.get(sessionKey, String(message.toolId))?.taskType === LOCAL_BASH_TASK_TYPE) {
            const callId = String(message.toolId);
            const task = antigravityBackgroundWork.get(sessionKey, callId);
            if (task && antigravityBackgroundWork.end(sessionKey, callId)) {
              writer.send(createTaskStatusMessage(
                {
                  provider: PROVIDER,
                  sessionId: capturedSessionId,
                  taskId: callId,
                  toolUseId: task.toolUseId,
                  taskType: LOCAL_BASH_TASK_TYPE,
                },
                { event: 'notification', status: 'failed' },
              ));
              broadcastBackgroundTasks();
            }
          }
        }
        // A spawn call stays until its receipt names its agents: the call's own
        // frames carry no id, and the receipt lands about a second later.
        if (translation.spawnStarted) {
          spawnCalls.set(translation.spawnStarted.toolCallId, {
            specs: translation.spawnStarted.specs,
            boundCount: 0,
            reportedAt: Date.now(),
          });
        }
        if (translation.spawnSettled) {
          const call = spawnCalls.get(translation.spawnSettled.toolCallId);
          if (call) call.reportedAt = Date.now();
        }
        const pendingTool = translation.toolPending;
        const cardToolName = pendingTool?.cardToolName;
        if (pendingTool?.toolName === QUESTION_TOOL_NAME && cardToolName) {
          const { toolCallId, cardInput } = pendingTool;
          if (!pendingAskHolder.current && !seenQuestions.has(toolCallId) && !cancellation.signal.aborted) {
            seenQuestions.add(toolCallId);
            pendingAskCallId = toolCallId;
            const requestId = generateMessageId('acp_ask');
            const questionFrame = createNormalizedMessage({
              id: generateMessageId(PROVIDER),
              kind: 'permission_request',
              requestId,
              toolName: cardToolName,
              toolId: toolCallId,
              input: cardInput,
              context: undefined,
              canInterrupt: false,
              sessionId: capturedSessionId,
              provider: PROVIDER,
            });
            cardHold += 1;
            clearWatchdog();
            // The engine echoes the question text as a message chunk beside
            // the card; hold those chunks until the answer prompt goes out.
            translator.holdQuestionEcho();
            pendingAskHolder.current = new Promise<AcpCardOutcome>((resolveAnswer) => {
              antigravityAcpCards.add({
                requestId,
                sessionId: sessionKey,
                frameSessionId: capturedSessionId,
                toolName: cardToolName,
                toolId: toolCallId,
                input: cardInput,
                receivedAt: new Date(),
                writer: cardWriter,
                settle: (outcome) => {
                  cardHold -= 1;
                  if (!settled) touchWatchdog();
                  resolveAnswer(outcome);
                },
              });
            });
            cardWriter.send(questionFrame);
          }
        }
        if (translation.spawnStarted) void reconcileSpawnsAndReports();
      });

      finishAgentTails = async (): Promise<void> => {
        if (reportsClosed) return;
        reportsClosed = true;
        clearInterval(reportTimer);
        let timer: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            Promise.all([reportRead, agentTail.stopAll()]),
            new Promise<void>((resolve) => {
              timer = setTimeout(() => {
                console.warn('[AntigravityAcp] Final agent transcript reads did not finish in time; settling without them.');
                resolve();
              }, AGENT_TAIL_FINAL_READ_TIMEOUT_MS);
            }),
          ]);
        } catch (error) {
          console.error('[AntigravityAcp] Failed to finish agent transcript tails:', error);
        } finally {
          clearTimeout(timer);
        }
      };

      // The turn travels as one text block with the same attachment tags the
      // print path embeds, so prompt contents stay identical between modes.
      const hasAttachments =
        normalizeAttachmentDescriptors(options.images).length > 0
        || normalizeAttachmentDescriptors(options.files).length > 0;
      const promptWithAttachments = appendFilesInputTag(
        appendImagesInputTag(command || '', options.images),
        options.files,
      );

      const settleAgentsAtTurnEnd = (judge: 'transcript' | 'stopped') => {
        const outstanding = antigravityBackgroundWork.list().find((entry) => entry.sessionId === sessionKey)?.tasks ?? [];
        for (const task of outstanding) {
          writer.send(createTaskStatusMessage(
            {
              provider: PROVIDER,
              sessionId: capturedSessionId,
              taskId: task.taskId,
              toolUseId: task.toolUseId,
              taskType: LOCAL_AGENT_TASK_TYPE,
            },
            { event: 'notification', status: judge === 'stopped' ? 'stopped' : judgeAntigravityAgent(task.taskId) },
          ));
        }
        antigravityBackgroundWork.clearSession(sessionKey);
      };

      stopAbortedOutput = async () => {
        const closed = translator.closeOpenSegment();
        if (closed) writer.send(closed);
        await finishAgentTails?.();
        if (antigravityBackgroundWork.hasSession(sessionKey)) {
          settleAgentsAtTurnEnd('stopped');
          broadcastBackgroundTasks();
        }
      };

      touchWatchdog();

      if (!(command && command.trim()) && !hasAttachments) {
        // Nothing to run (parity: the print path exits its process at once).
        if (!completeSent) {
          completeSent = true;
          writer.send(createCompleteMessage({ provider: PROVIDER, sessionId: capturedSessionId, exitCode: 0 }));
        }
        settled = true;
        return { sessionId: capturedSessionId, success: true };
      }

      const promptFailure: { error: Error | null } = { error: null };
      const sendPrompt = (text: string) => {
        cancellation.signal.throwIfAborted();
        touchWatchdog();
        return handle.client.request('session/prompt', {
          sessionId: handle.sessionId,
          prompt: [{ type: 'text', text }],
        }).catch((error: Error) => {
          promptFailure.error = error;
          return null;
        });
      };
      // Every receipt already in the transcript belongs to an earlier turn;
      // from here on, an unbound receipt can only be this run's own spawn.
      await seedBoundSpawnIds();
      cancellation.signal.throwIfAborted();
      const targetNativeSessionId = handle.sessionId;
      const needsPersistVerify = typeof options.onUserInputPersisted === 'function';
      let preTurnUserCount = 0;
      if (needsPersistVerify && (handle.continuity !== 'started' || Boolean(providerSessionId))) {
        try {
          const priorHistory = await historyReader.fetchHistory(targetNativeSessionId, {});
          preTurnUserCount = priorHistory.messages.filter((m) => m.kind === 'text' && m.role === 'user').length;
        } catch {
          preTurnUserCount = Number.MAX_SAFE_INTEGER;
        }
      }
      cancellation.signal.throwIfAborted();
      notes.markTurnLoopActive(true);
      selection.verifyBeforePrompt();
      let promptPromise = sendPrompt(promptWithAttachments);
      verifyAbortedInputPersisted = needsPersistVerify
        ? async () => {
          try {
            const currentHistory = await historyReader.fetchHistory(targetNativeSessionId, {});
            const currentUserCount = currentHistory.messages.filter((m) => m.kind === 'text' && m.role === 'user').length;
            return currentUserCount > preTurnUserCount;
          } catch {
            return false;
          }
        }
        : undefined;
      // Start title generation only after the first prompt passed selection checks.
      enqueueSessionTitle();

      type AcpRaceOutcome =
        | { ended: 'response'; result: unknown }
        | { ended: 'exit'; info: { code: number | null; signal: NodeJS.Signals | null } };
      const awaitTurnEnd = (): Promise<AcpRaceOutcome> =>
        Promise.race([
          promptPromise.then((result) => ({ ended: 'response' as const, result })),
          handle.client.whenExit().then((info) => ({ ended: 'exit' as const, info })),
        ]);

      /**
       * Fails the run once its frames and notifications have gone out. Always
       * throws, so callers fall into the catch's settled short-circuit.
       */
      const settleTurnFailure = async (description: string): Promise<never> => {
        clearWatchdog();
        const failure = watchdogExpired
          ? `Antigravity CLI produced no output for ${idleTimeout} and was terminated.`
          : description;
        const closed = translator.closeOpenSegment();
        if (closed) writer.send(closed);
        await finishAgentTails?.();
        settleAgentsAtTurnEnd('stopped');
        cleanupApprovalNotes?.('ended');
        if (!completeSent) {
          completeSent = true;
          writer.send(createCompleteMessage({ provider: PROVIDER, sessionId: capturedSessionId, exitCode: 1 }));
        }
        writer.send(createNormalizedMessage({
          id: generateMessageId(PROVIDER),
          kind: 'error',
          content: failure,
          sessionId: capturedSessionId,
          provider: PROVIDER,
          isError: true,
        }));
        if (!suppressNotifications) {
          notifyRunFailed({
            userId: writer.userId != null ? String(writer.userId) : null,
            provider: PROVIDER,
            sessionId,
            sessionName: sessionSummary,
            error: failure,
          });
        }
        settled = true;
        throw new Error(failure);
      };

      /**
       * Fails the run after the engine died mid-turn — shared by the first
       * race, the answer rounds and the parked question, which all race
       * against the same exit. Delegates to {@link settleTurnFailure}, which
       * always throws; callers throw their own unreachable guard after it.
       */
      const settleFromEngineExit = async (info: { code: number | null; signal: NodeJS.Signals | null }): Promise<void> => {
        const failure = promptFailure.error?.message ?? `Antigravity CLI exited (code: ${info.code ?? info.signal}).`;
        await settleTurnFailure(failure);
      };

      // The turn loop: each round races the prompt response against an engine
      // exit, and an end_turn that parked on a question holds the run until
      // the card answers — the answer prompt continues on this same run, so
      // its frames stream through the writer that showed the card.
      let race = await awaitTurnEnd();
      let wasCancelled = false;
      let endedWithEndTurn = false;
      let resultUsage = { used: 0, inputTokens: 0, outputTokens: 0 };
      for (;;) {
        if (cancellation.signal.aborted && (race.ended === 'exit' || promptFailure.error)) {
          cancellation.signal.throwIfAborted();
        }
        if (race.ended === 'exit') {
          await settleFromEngineExit(race.info);
          throw new Error('unreachable: settleFromEngineExit always throws');
        }

        // The engine answered the prompt itself with a JSON-RPC error (auth
        // expired, conversation gone, overloaded) while staying alive: the
        // user's message would otherwise vanish into a success-shaped settle.
        if (promptFailure.error instanceof Error) {
          await settleTurnFailure(promptFailure.error.message);
          throw new Error('unreachable: settleTurnFailure always throws');
        }

        clearWatchdog();
        const response = readObjectRecord(race.result);
        const stopReason = readOptionalString(response?.stopReason);
        wasCancelled = stopReason === 'cancelled';
        endedWithEndTurn = stopReason === 'end_turn';

        // Any stop reason outside the two known ones (an engine upgrade
        // inventing a new terminal state, a refusal) is not a success.
        if (stopReason !== 'end_turn' && stopReason !== 'cancelled') {
          await settleTurnFailure(`Antigravity turn ended unexpectedly (stop reason: ${stopReason ?? 'unknown'}).`);
          throw new Error('unreachable: settleTurnFailure always throws');
        }

        // The response usage is the round's authoritative bill; context stays
        // the last usage_update reading (identical accounting to the print
        // path). By the time `session/prompt` resolves, `agy` has committed the
        // turn's `gen_metadata` row with the true active `max_context_tokens`.
        resultUsage = readAntigravityUsageRecord(response?.usage ?? null);
        const postTurnWindow = readAntigravityConversationContextWindow(capturedSessionId);
        if (postTurnWindow && (postTurnWindow.latestGenIdx > baselineGenIdx || !modelChangedForTurn)) {
          lastKnownContextWindow = postTurnWindow.maxContextTokens;
          baselineGenIdx = postTurnWindow.latestGenIdx;
          modelChangedForTurn = false;
        }
        if (resultUsage.used > 0 || resultUsage.inputTokens > 0 || resultUsage.outputTokens > 0) {
          runCumulative = { ...resultUsage };
          // Mid-turn `usage_update` frames have no halves of their own; keep
          // the settled bill on this run's translator and for the session's
          // later turns (a fresh translator per run) so they re-report it
          // instead of wiping the turn-end numbers the panel already showed.
          translator.setLastCumulative(resultUsage);
          acpLastBills.set(sessionKey, { ...resultUsage });
          const contextReading = lastContextReading ?? { ...resultUsage };
          const tokenBudget = {
            used: contextReading.used,
            total: lastKnownContextWindow ?? lastReportedWindowSize ?? 0,
            inputTokens: contextReading.inputTokens,
            outputTokens: contextReading.outputTokens,
            breakdown: { input: contextReading.inputTokens, output: contextReading.outputTokens },
            cumulative: { ...runCumulative },
          };
          writer.send(createNormalizedMessage({
            id: generateMessageId(PROVIDER),
            kind: 'status',
            text: 'token_budget',
            tokenBudget,
            sessionId: capturedSessionId,
            provider: PROVIDER,
          }));
          void persistAntigravityTokenUsage(capturedSessionId, tokenBudget);
        }

        if (wasCancelled || cancellation.signal.aborted) {
          break;
        }

        const handedOver = notes.peekHandover();
        if (stopReason === 'end_turn' && handedOver) {
          notes.clearHandover();
          handedOver.adopted = true;
          notes.acceptHandover(handedOver.entry);
          promptPromise = handedOver.wrappedPromise;
          race = await awaitTurnEnd();
          continue;
        }

        if (stopReason === 'end_turn') {
          notes.flushPendingApproveDispatches();
        }

        if (stopReason === 'end_turn' && notes.hasQueuedPostTurnNotes() && cardHold === 0) {
          let dispatchedNextPrompt = false;
          while (notes.hasQueuedPostTurnNotes() && cardHold === 0) {
            if (cancellation.signal.aborted) break;
            const entry = notes.takeNextPostTurnNote();
            const timing: PermissionNoteTiming = entry.allow ? 'after_tool' : 'after_rejection';
            entry.timing = timing;
            let immediateErr: Error | null = null;
            touchWatchdog();
            const rawNotePrompt = handle.client.request('session/prompt', {
              sessionId: handle.sessionId,
              prompt: [{ type: 'text', text: entry.text }],
            });
            const probePromise = rawNotePrompt.catch((error: Error) => {
              immediateErr = error;
              return null;
            });
            await Promise.race([
              probePromise,
              new Promise<void>((resolve) => {
                const timer = setTimeout(resolve, 80);
                timer.unref();
              }),
            ]);
            notes.endPostTurnDispatch(entry);
            if (cancellation.signal.aborted) {
              notes.settlePostTurnCancelled(entry);
              break;
            }
            if (immediateErr) {
              notes.settlePostTurnFailed(entry, (immediateErr as Error).message || String(immediateErr));
              continue;
            }
            notes.acceptPostTurn(entry, timing);
            promptPromise = rawNotePrompt.catch((error: Error) => {
              promptFailure.error = error;
              notes.settleLatePromptFailure(entry, error);
              return null;
            });
            race = await awaitTurnEnd();
            dispatchedNextPrompt = true;
            break;
          }
          if (dispatchedNextPrompt) {
            continue;
          }
        }

        const parkedAsk = pendingAskHolder.current;
        if (stopReason === 'end_turn' && parkedAsk) {
          // Keep the promise even if the gateway already removed the card.
          // A fast answer can arrive before agy returns end_turn.
          const parkRace = await Promise.race([
            parkedAsk.then((outcome) => ({ ended: 'answer' as const, outcome })),
            handle.client.whenExit().then((info) => ({ ended: 'exit' as const, info })),
          ]);
          pendingAskHolder.current = null;
          cancellation.signal.throwIfAborted();
          if (parkRace.ended === 'exit') {
            await settleFromEngineExit(parkRace.info);
            throw new Error('unreachable: settleFromEngineExit always throws');
          }
          const outcome = parkRace.outcome;
          translator.releaseQuestionEcho();
          const settledAskCallId = pendingAskCallId;
          pendingAskCallId = null;
          const denialText = formatQuestionAnswers({});
          if (settledAskCallId) askAcknowledgements.set(settledAskCallId, denialText);
          if (outcome.expired || !outcome.allow) {
            // Denied or timed out: the engine's next input would be read as
            // the answer, so tell it the user declined and let it finish on
            // its own judgment instead of leaving the ask parked under the
            // session. The judgment turn streams here and settles the run.
            promptPromise = sendPrompt(denialText);
            race = await awaitTurnEnd();
            continue;
          }
          const updatedInput = outcome.updatedInput;
          const answerText = updatedInput && typeof updatedInput === 'object' && 'answers' in (updatedInput as AnyRecord)
            ? formatQuestionAnswers((updatedInput as AnyRecord).answers)
            : outcome.message?.trim() || 'Continue.';
          // The answer travels as the next prompt; the engine folds it into
          // the parked ask and continues the same conversation, so this loop
          // round streams the continuation's frames through the same writer.
          translator.releaseQuestionEcho();
          if (settledAskCallId) askAcknowledgements.set(settledAskCallId, answerText);
          promptPromise = sendPrompt(answerText);
          race = await awaitTurnEnd();
          continue;
        }

        if (stopReason === 'end_turn' && notes.hasActiveNotes()) {
          await notes.settleReadByModelAtEndTurn();
        }
        break;
      }
      notes.markTurnLoopActive(false);

      // end_turn is a text boundary: close the reply segment now, not after
      // the drain below. A drain can hold the run open for many minutes, and
      // an open segment stays a growing `__streaming_` row on the client that
      // no history refresh reconciles — the transcript's copy of the same
      // reply rendered right beside it, twice, for the whole wait.
      const closedAtEndTurn = translator.closeOpenSegment();
      if (closedAtEndTurn) writer.send(closedAtEndTurn);

      // agy's ACP prompt response does not wait for spawned subagents the
      // way print mode does: the model may yield end_turn while its reviewer
      // agents are still running, and their reports (plus the parent's own
      // follow-up prose) keep arriving on the stream afterwards. When spawn
      // calls or bound agents are still outstanding, hold the run open until
      // the report reconciliation empties the registry — print's
      // wait-for-agents behaviour, adapted to the early end_turn. The engine
      // keeps streaming during the drain, so the watchdog stays armed and an
      // abort or engine exit ends it immediately.
      //
      // agy 1.5.25 ends the turn at once when it gives up on an agent (a
      // refused command ends the subagent without a report). An agent whose
      // transcript has gone quiet between steps is then settled from what it
      // wrote instead of being waited for; one inside a long step still is.
      if (!wasCancelled && endedWithEndTurn && outstandingBackgroundWork()) {
        console.info(`[AntigravityAcp] end_turn with outstanding background work; draining session ${sessionKey}`);
        while (
          outstandingBackgroundWork()
          && !handle.client.isClosed()
          && !cancellation.signal.aborted
        ) {
          // A daemon wait is silent by design; each poll counts as activity
          // so the idle watchdog cannot kill a long background run (Godot
          // import + full regression suites routinely outlast 30 quiet
          // minutes). A truly wedged daemon shows as a running strip entry
          // the user can abort.
          touchWatchdog();
          if (agentsGoneQuiet()) {
            console.info(`[AntigravityAcp] the turn ended and its agents stopped writing; settling them: session ${sessionKey}`);
            break;
          }
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, AGENT_REPORT_POLL_INTERVAL_MS);
            timer.unref?.();
          });
        }
        cancellation.signal.throwIfAborted();
        // A short grace for the parent's final summary prose, which trails
        // the last report on the same stream.
        if (!handle.client.isClosed()) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 3_000);
            timer.unref?.();
          });
        }
      }

      const closed = translator.closeOpenSegment();
      if (closed) writer.send(closed);
      await finishAgentTails();
      if (antigravityBackgroundWork.hasSession(sessionKey)) {
        settleAgentsAtTurnEnd('transcript');
        broadcastBackgroundTasks();
      }

      if (wasCancelled || cancellation.signal.aborted) return await finishAborted();
      reportUserInputPersisted(true);
      if (!completeSent) {
        completeSent = true;
        const completeMsg = createCompleteMessage({
          provider: PROVIDER,
          sessionId: capturedSessionId,
          exitCode: 0,
        });
        if (resultUsage.used > 0) completeMsg.tokens = resultUsage.used;
        writer.send(completeMsg);
      }

      if (!suppressNotifications) {
        notifyRunStopped({
          userId: writer.userId != null ? String(writer.userId) : null,
          provider: PROVIDER,
          sessionId,
          sessionName: sessionSummary,
          stopReason: 'completed',
        });
      }
      enqueueSessionTitle();
      settled = true;
      return {
        sessionId: capturedSessionId,
        success: true,
      };
    } catch (error) {
      clearWatchdog();
      // Paths that already reported their failure (exit race, watchdog) mark
      // themselves settled before throwing; only unexpected errors report
      // here, exactly once.
      if (settled) throw error;
      if (cancellation.signal.aborted) return await finishAborted();
      const failure = error instanceof Error ? error.message : String(error);
      writer.send(createNormalizedMessage({
        id: generateMessageId(PROVIDER),
        kind: 'error',
        content: failure,
        sessionId: sessionId ?? null,
        provider: PROVIDER,
        isError: true,
      }));
      if (!completeSent) {
        completeSent = true;
        writer.send(createCompleteMessage({ provider: PROVIDER, sessionId: sessionId ?? null, exitCode: 1 }));
      }
      if (!suppressNotifications) {
        notifyRunFailed({
          userId: writer.userId != null ? String(writer.userId) : null,
          provider: PROVIDER,
          sessionId,
          sessionName: sessionSummary,
          error: failure,
        });
      }
      settled = true;
      throw error instanceof Error ? error : new Error(failure);
    } finally {
      cleanupApprovalNotes?.(cancellation.signal.aborted ? 'cancelled' : 'ended');
      settled = true;
      clearWatchdog();
      unsubscribe?.();
      try {
        if (release) {
          acpLiveRunPumps.delete(sessionKey);
          acpRoutedTranslators.delete(sessionKey);
          antigravityAcpCards.retractAllForSession(sessionKey, { allow: false, closed: true, message: 'The turn was closed.' });
          await finishAgentTails?.();
        }
      } finally {
        await release?.();
        acpActiveTurns.delete(sessionKey);
      }
    }
  }

  /**
   * Aborts an active Antigravity session over ACP: pending cards are denied
   * first (so parked question runs wake and settle as aborted, and in-flight
   * permission prompts cancel), then the in-flight turn is cancelled.
   */
  async abort(sessionId: string): Promise<boolean> {
    const cancellation = acpActiveTurns.get(sessionId);
    const cancelled = acpManagerInstance?.cancelTurn(sessionId);
    cancellation?.abort();
    const settledCards = antigravityAcpCards.retractAllForSession(sessionId, { allow: false, aborted: true }).length;
    return Boolean(cancellation || cancelled || settledCards > 0);
  }
}

export const antigravityRuntime = new AntigravityRuntimeProvider();
