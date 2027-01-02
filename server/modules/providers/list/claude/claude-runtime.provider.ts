/**
 * Claude SDK Integration
 *
 * This module provides SDK-based integration with Claude using the @anthropic-ai/claude-agent-sdk.
 * It mirrors the interface of claude-cli.js but uses the SDK internally for better performance
 * and maintainability.
 *
 * Key features:
 * - Direct SDK integration without child processes
 * - Session management with abort capability
 * - Options mapping between CLI and SDK formats
 * - WebSocket message streaming
 */

import crypto from 'crypto';
import { promises as fs, statSync } from 'fs';
import os from 'os';
import path from 'path';

import { query } from '@anthropic-ai/claude-agent-sdk';
import type { ElicitationRequest, ElicitationResult, EffortLevel, Options, PermissionMode, Query, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';

import { createBackgroundWorkTracker, endsTaskWithoutReply } from '@/modules/providers/list/claude/claude-background-work.js';
import { getClaudeConfigDir } from '@/modules/providers/list/claude/claude-data-root.js';
import { createSubagentOriginTracker } from '@/modules/providers/list/claude/claude-subagent-origin.js';
import {
  appendFilesInputTag,
  buildClaudeUserContent,
  normalizeImageDescriptors
} from '@/shared/image-attachments.js';
import { stripBotContextEnvelopeText } from '@/shared/bot-context-envelope.js';
import { readClaudeConfiguredModel } from '@/modules/providers/list/claude/claude-configured-model.provider.js';
import {
  CLAUDE_PREDEFINED_MODELS,
  CLAUDE_ULTRACODE_EFFORT
} from '@/modules/providers/list/claude/claude-models.provider.js';
import { resolveClaudeCodeExecutablePath } from '@/shared/claude-cli-path.js';
import {
  createNotificationEvent,
  notifyBackgroundWorkCompleted,
  notifyRunFailed,
  notifyRunStopped,
  notifyUserIfEnabled
} from '@/modules/notifications/index.js';
import { sessionHistoryCache } from '@/modules/providers/services/session-history-cache.service.js';
import { resolveModelContextWindow } from '@/modules/providers/services/model-context-window.service.js';
import { isOpenCodeGateway } from '@/modules/providers/list/claude/claude-gateway.js';
import {
  getReportedClaudeContextWindow,
  rememberClaudeContextWindow
} from '@/modules/providers/services/claude-usage.js';
import { AppError, canonicalClaudeSubagentToolName, createCompleteMessage, createNormalizedMessage, isAutoApprovedManagedMcpTool, resolveModelEffort } from '@/shared/utils.js';
import type {
  ActiveBackgroundTask,
  NormalizedMessage,
  ProviderModelsDefinition,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SessionBackgroundWork,
  SessionDynamicMcpServer,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink
} from '@/shared/types.js';
import { askClaudeSideQuestion } from '@/modules/providers/list/claude/claude-side-question.provider.js';

export { createBackgroundWorkTracker, extractBackgroundTasks, startsBackgroundWork } from '@/modules/providers/list/claude/claude-background-work.js';

//----------------- RUNTIME-LOCAL TYPES ------------

/**
 * The SDK's query handle, plus the session-title request the CLI ships but the
 * SDK's types do not declare. `generateSessionTitle` resolves to the title
 * string (or null/undefined when it declines); callers only test truthiness.
 */
type ClaudeQuery = Query & {
  generateSessionTitle?: (description: string, options: { persist: boolean }) => unknown;
};

/**
 * SDK options as this module builds them. `mapCliOptionsToSDK` always sets
 * these fields, so consumers may read them without undefined checks.
 */
type ClaudeSdkOptions = Options & {
  env: NonNullable<Options['env']>;
  allowedTools: string[];
  disallowedTools: string[];
  model: string;
  permissionMode: PermissionMode;
};

/**
 * An SDK stream message with the loose fields the runtime reads across the
 * union: the subagent marker, the uuid feed, and system task fields the SDK
 * types only on some members.
 */
type ClaudeStreamMessage = SDKMessage & {
  /** `--replay-user-messages` 打在 CLI 读到的 stdin 回显上的标记（upstream #1760）。 */
  isReplay?: boolean;
  parent_tool_use_id?: string | null;
  parentToolUseId?: string | null;
  uuid?: string;
  session_id?: string;
  slash_commands?: string[];
  status?: string;
};

/**
 * The writer this runtime accepts: the shared provider contract plus the live
 * reconnect hook the gateway's chat-session writer implements.
 */
type ClaudeWriter = ProviderRuntimeWriter & {
  updateWebSocket?(newRawWs: unknown): void;
};

/** A client's answer to one tool-permission request; a cancellation carries none. */
type ApprovalDecision = {
  allow?: boolean;
  cancelled?: boolean;
  updatedInput?: unknown;
  message?: string;
  rememberEntry?: unknown;
};

// An MCP server's request for input travels as a permission request under this
// name. It is not a tool the model can call: the name routes the request to the
// client's McpElicitation panel and keys it in the pending-approval list, so a
// page refresh replays it like any other prompt.
const MCP_ELICITATION_TOOL_NAME = 'McpElicitation';

/**
 * Turns the client's answer to an McpElicitation request into the MCP result.
 * The panel accepts with `updatedInput.content` and declines with a denial. No
 * answer at all (an abort, a closed run) is `cancel`, never an invented accept.
 */
function toElicitationResult(decision: ApprovalDecision, mode: ElicitationRequest['mode']): ElicitationResult {
  if (!decision || decision.cancelled) {
    return { action: 'cancel' };
  }
  if (!decision.allow) {
    return { action: 'decline' };
  }
  // A URL request is accepted without content: accepting is consent to open
  // the page, and the server learns the outcome from the page itself.
  if (mode === 'url') {
    return { action: 'accept' };
  }
  const content = (decision.updatedInput as Record<string, unknown> | undefined)?.content;
  const fields: Record<string, string | number | boolean | string[]> = {};
  if (content && typeof content === 'object' && !Array.isArray(content)) {
    for (const [key, value] of Object.entries(content as Record<string, unknown>)) {
      // Form fields are flat primitives, or string lists for multi-select.
      const isPrimitive = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
      const isStringList = Array.isArray(value) && value.every((item) => typeof item === 'string');
      if (isPrimitive || isStringList) {
        fields[key] = value as string | number | boolean | string[];
      }
    }
  }
  return { action: 'accept', content: fields };
}

/** Approval metadata the run stamps on its resolvers so lookups can filter by session. */
type ApprovalRequestMetadata = {
  _sessionId?: string | null;
  _toolName?: string;
  _input?: unknown;
  _context?: unknown;
  _runToken?: symbol;
  _receivedAt?: Date;
};

/** The pending-approvals map entry: callable resolver plus its stamped metadata. */
type ApprovalResolver = ((decision: ApprovalDecision) => void) & ApprovalRequestMetadata & {
  _cancel?: (reason: string) => void;
};

/** Options `waitForToolApproval` accepts. */
type ApprovalWaitOptions = {
  timeoutMs?: number;
  signal?: AbortSignal;
  onCancel?: (reason: string) => void;
  metadata?: ApprovalRequestMetadata;
};

/** A context-window budget as published on the `token_budget` status event. */
type TokenBudget = {
  used: number;
  total: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheTokens?: number;
  breakdown: { input: number; output: number };
};

/** What a turn hands a held process so it can start there instead of a fresh one. */
type ClaudeTurnPreparation = {
  sdkOptions: ClaudeSdkOptions;
  promptMessages: SDKUserMessage[];
  baseAllowedTools: string[];
  compatibilityKey: string;
  configFingerprint: string;
  modelTakesEffort: boolean;
};

/** A later turn queued onto the session's held process. */
type HeldTurnRequest = {
  command: string;
  options: ClaudeRunOptions;
  writer: ClaudeWriter;
} & ClaudeTurnPreparation;

type TurnResolve = (value: void | PromiseLike<void>) => void;

/** A turn handed over but not yet written into the held process. */
type PendingHeldTurn = HeldTurnRequest & {
  resolve: TurnResolve;
  starting?: boolean;
};

/** The hooks a run installs on its session entry for the rest of the host. */
type SteerInput = (request: { command: string; images?: unknown; files?: unknown; messageId: string }) => Promise<boolean>;

type ClaudeTurnHooks = {
  isTurnInFlight: (() => boolean) | null;
  /** 把一条用户消息写进在途回合的 stdin（steering）；回合已上报完成时返回 false。 */
  steerInput: SteerInput | null;
  continueTurn: ((next: HeldTurnRequest) => Promise<void> | null) | null;
  withdrawPendingTurn: (() => boolean) | null;
  isResidentIdle: (() => boolean) | null;
  hasWork: (() => boolean) | null;
  writtenByAnotherWhileIdle: (() => Promise<boolean>) | null;
  /** Hard-stops the CLI process; only a stop that gives up the process uses it. */
  abortProcess: (() => void) | null;
};

/** One live CLI process entry in the session map. */
type ActiveClaudeSession = {
  instance: ClaudeQuery;
  startTime: number;
  status: 'active' | 'aborted';
  writer: ClaudeWriter | null;
  releaseInput: (() => void) | null;
  /** Set while background work owes the session a follow-up reply. */
  backgroundReplyPending?: boolean;
  /**
   * Mirrors the run-local `inputReleased`: set the moment the entry's
   * release ran, so a native side question can tell a live stdin from a
   * released one without reaching into the run's closure.
   */
  inputReleased?: boolean;
  /**
   * Native side questions (upstream #1673) currently in flight against this
   * entry's live query. A release requested while this is above zero is
   * deferred — closing stdin would drop the question — and picked back up by
   * the question's own `finally` once the count reaches zero.
   */
  pendingNativeSideQuestions?: number;
  /** Set when a release was deferred because of the count above. */
  releaseDeferred?: boolean;
} & ClaudeTurnHooks;

/** The per-run options `queryClaudeSDK` accepts. */
type ClaudeRunOptions = {
  /** The app session id; the SDK only ever sees the provider-native one. */
  sessionId?: string;
  /** Session display name carried into notifications and held-turn handovers. */
  sessionSummary?: string | null;
  cwd?: string;
  model?: string | null;
  /** Resolved model from Claude settings / ANTHROPIC_MODEL when `model` is "default". */
  configuredModel?: string;
  /** Ask the SDK for partial stream events so replies appear while being written. */
  streamsText?: boolean;
  effort?: string | null;
  effortModels?: ProviderModelsDefinition;
  toolsSettings?: {
    allowedTools?: string[];
    disallowedTools?: string[];
    skipPermissions?: boolean;
  };
  /** Explicit boolean override when server policy clamps bypass permissions. */
  skipPermissions?: boolean;
  permissionMode?: PermissionMode;
  images?: unknown;
  files?: unknown;
  /** Provider-native session id to resume; resolved by the caller for app sessions. */
  providerSessionId?: string | null;
  resumeAnchorId?: string;
  resumeFromScratch?: boolean;
  /** 网关提供的可信领取回调；排队消息已修改或取消时返回 false。 */
  onBeforeInputAccepted?: () => boolean;
  /** 网关提供的可信确认回调，表示 SDK 已消费本轮输入。 */
  onInputAccepted?: () => void;
  /** 网关保留的落盘确认回调，仅在本轮用户输入已写入持久化会话转录时上报 true。 */
  onUserInputPersisted?: (persisted?: boolean) => void;
  /** Internal: start a fresh process even when a held one could take the turn. */
  skipHeldProcess?: boolean;
  /** The caller drives this session's later turns through this runtime (the chat gateway). */
  residentBetweenTurns?: boolean;
  /** Canonical project path owning this session (may differ from worktree `cwd`). */
  projectPath?: string;
  /** Refuse to start a replacement native session when strict resume cannot bind to the prior one. */
  strictResume?: boolean;
  /** Suppress routine stopped/failed notifications while keeping permission requests active. */
  suppressNotifications?: boolean;
  /** Internal: the idle-turn resend already ran once for this prompt. */
  idleResendAttempt?: boolean;
  /**
   * Nobody will answer MCP elicitation forms for this run (upstream #1766: the
   * agent API's default). The onElicitation callback stays unset, so the SDK
   * declines such requests at once instead of waiting on an answer that cannot
   * come. Chat turns leave it unset and show the forms.
   */
  unattended?: boolean;
  /** Per-session dynamic MCP servers injected by the server (e.g. `cloudcli-bot`) without mutating `~/.claude.json`. */
  sessionMcpServers?: SessionDynamicMcpServer[];
  /** Fixed L0-only system prompt appended to the `claude_code` preset for Bot sessions. */
  botSystemPrompt?: string;
};

/** The stdin wrapper that keeps a CLI process alive between and across turns. */
type HeldPromptStream = {
  stream: AsyncGenerator<SDKUserMessage, void>;
  release: () => void;
  /**
   * Writes messages into the same stdin. A single message may carry steering
   * fields (`priority: 'next'` + a `uuid`, upstream #1760); resolves to
   * whether it was queued — false once the stream has been released.
   */
  push: (messages: SDKUserMessage | (SDKUserMessage & { priority?: string }) | Array<SDKUserMessage>, onConsumed?: () => void) => boolean;
};

//----------------- PROCESS REGISTRY ------------

const activeSessions = new Map<string, ActiveClaudeSession>();
// Outstanding background tasks per live session, keyed like activeSessions. An
// entry lives exactly as long as the map entry it shadows: cleared when the
// session is removed, and reset when a newer run takes the key over.
const backgroundWork = createBackgroundWorkTracker();
/** How long an approval request waits for the stream to show its tool call before going without an origin. */
const SUBAGENT_ORIGIN_WAIT_MS = 1500;

const pendingToolApprovals = new Map<string, ApprovalResolver>();
// Query instances cancelled via abort-session. The abort handler sends the
// terminal `complete` (aborted: true) to the client, so the run loop must not
// emit a second one when its generator winds down.
const abortedInstances = new WeakSet<object>();
// Query instances interrupted because a newer run took over their session id
// (see addSession). Their run loops must stay silent on wind-down: the map
// entry, the abort flag, and all client-facing events belong to the new run.
const supersededInstances = new WeakSet<object>();
// Query instances whose reply the user stopped while background work it
// launched was still running. Like Esc in the CLI, only the turn is
// interrupted: the process stays up for that work, and the interrupted
// turn's `result` hands the run over to the usual post-turn hold.
// Keyed by query instance; the value tells one stop's fallback timer from a
// later stop's on the same process.
const turnOnlyAbortTokens = new WeakMap<object, symbol>();
// How long a turn-only stop waits for the interrupted turn's `result` before
// giving up on the process. The CLI answers interrupt() at once; this only
// catches one that never does, so it cannot sit on stdin for ever.
const TURN_ONLY_ABORT_RESULT_WAIT_MS = 30_000;
// How long a full stop waits for the CLI to take its interrupt before it ends
// the process regardless.
const FULL_STOP_INTERRUPT_WAIT_MS = 3_000;

/** Interrupts the query, rejecting if the CLI has not answered within `ms`. */
async function interruptWithin(instance: { interrupt: () => Promise<unknown> }, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const pending = Promise.resolve().then(() => instance.interrupt());
  // A late rejection after the timeout must not go unhandled.
  pending.catch(() => {});
  try {
    await Promise.race([
      pending,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`interrupt not answered within ${ms}ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
// How long a held process gets to switch model, permission mode or effort
// before the turn moves to a fresh process instead.
const HELD_PROCESS_SWITCH_TIMEOUT_MS = 10_000;

// Tools plan mode allows without asking. `Agent` is the CLI's current subagent
// tool; `Task` is its legacy name, which the CLI still resolves to `Agent` in
// permission rules (its legacy tool-name map), kept so rules written for older
// CLIs keep matching.
const PLAN_MODE_TOOLS = ['Read', 'Agent', 'Task', 'exit_plan_mode', 'TodoRead', 'TodoWrite', 'WebFetch', 'WebSearch'];

const TOOL_APPROVAL_TIMEOUT_MS = parseInt(process.env.CLAUDE_TOOL_APPROVAL_TIMEOUT_MS ?? '', 10) || 55000;

// How long background work may stay silent before its held process is let go.
// Holding the SDK's stdin open keeps the CLI from reading EOF as "print
// wind-down" and killing everything still running; it also lets the CLI push
// follow-up turns (background-task completions, Monitor notifications,
// scheduled wake-ups).
//
// The hold normally ends long before this: background work hands the process
// over to idle residency (below) as soon as it reports back, and a new turn
// either continues on the held process or supersedes it. This ceiling only
// catches work that never reports at all, so an abandoned session cannot leak
// a CLI process forever. The timer resets on every message, so it measures
// silence, not total time — and a dev server left running in the background
// prints nothing back for long stretches. Read on every use so an operator can
// change it without a restart (`0` waits indefinitely).
const DEFAULT_BG_WAIT_CEILING_MS = 24 * 60 * 60 * 1000;

/** How long background work may stay silent before the held process is released; 0 waits indefinitely. */
function bgWaitCeilingMs(): number {
  const value = Number.parseInt(process.env.CLOUDCLI_CLAUDE_BG_WAIT_CEILING_MS ?? '', 10);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_BG_WAIT_CEILING_MS;
}

// The CLI's own print wind-down ceiling, passed as
// CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS. Deliberately short and fixed: the hold
// above has already spent the configured wait, so once cloudcli closes stdin
// the CLI only needs a grace period to stop what is left. Reusing the hold
// value here stacked two waits and made the real deadline twice the
// configured one.
const CLI_BG_WIND_DOWN_GRACE_MS = 10 * 60 * 1000;

// Idle residency (docs/archive/引擎-Claude_2026-12-25.md): a process whose turn ended
// with nothing outstanding stays alive for the session's next turn, which
// then skips starting a CLI and resuming the whole transcript (measured on an
// 18MB session: 13–26s to the first reply on a fresh process, 1.5–1.8s on the
// same one). Read on every use so an operator can change them without a
// restart, and so tests can turn residency on and off.
const DEFAULT_RESIDENT_IDLE_MS = 10 * 60 * 1000;
const DEFAULT_RESIDENT_MAX = 4;

/** How long an idle process waits for the next turn; 0 turns residency off. */
function residentIdleMs(): number {
  const value = Number.parseInt(process.env.CLOUDCLI_CLAUDE_RESIDENT_IDLE_MS ?? '', 10);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_RESIDENT_IDLE_MS;
}

/** How many idle processes stay alive at once; processes held for background work are not counted. */
function residentMax(): number {
  const value = Number.parseInt(process.env.CLOUDCLI_CLAUDE_RESIDENT_MAX ?? '', 10);
  return Number.isFinite(value) && value >= 0 ? value : DEFAULT_RESIDENT_MAX;
}

// Idle processes in the order they went idle, oldest first, so the oldest is
// the one let go when there are too many. Keyed by session; the instance
// tells a stale entry from the session's current process.
const idleResidents = new Map<string | null, { instance: ClaudeQuery; release: () => void }>();

function registerIdleResident(sessionKey: string | null, instance: ClaudeQuery, release: () => void): void {
  idleResidents.delete(sessionKey);
  idleResidents.set(sessionKey, { instance, release });
  while (idleResidents.size > residentMax()) {
    const oldest = idleResidents.entries().next();
    if (oldest.done) break;
    const [oldestKey, oldestEntry] = oldest.value;
    idleResidents.delete(oldestKey);
    oldestEntry.release();
  }
}

function unregisterIdleResident(sessionKey: string | null, instance: ClaudeQuery): void {
  if (idleResidents.get(sessionKey)?.instance === instance) idleResidents.delete(sessionKey);
}

// Sessions being archived or deleted: no turn may start in them until the
// action is over (see `closeSessionAdmission`).
const closedAdmissions = new Set<string>();

/**
 * The modification times of the configuration a CLI process reads once, at
 * start. Measured: a process does not see a CLAUDE.md written after it
 * started, and a fresh one does. An idle-resident process whose fingerprint
 * differs from the next turn's cannot take that turn.
 *
 * The skills, commands, agents and rules folders are read one level down:
 * each skill's `SKILL.md` and each file directly in the other folders. A
 * folder's own time changes only when a direct child is added or removed, so
 * editing `skills/deploy/SKILL.md` would otherwise go unseen. Files deeper
 * than that, and files a CLAUDE.md pulls in with `@path`, are not followed.
 */
async function readClaudeConfigFingerprint(cwd: string | undefined): Promise<string> {
  const userDir = path.join(os.homedir(), '.claude');
  const files = [
    path.join(userDir, 'settings.json'),
    path.join(userDir, 'CLAUDE.md'),
    path.join(userDir, 'plugins', 'installed_plugins.json'),
  ];
  const folders = [userDir];
  if (cwd) {
    const projectDir = path.join(cwd, '.claude');
    files.push(
      path.join(cwd, '.mcp.json'),
      path.join(projectDir, 'CLAUDE.md'),
      path.join(projectDir, 'settings.json'),
      path.join(projectDir, 'settings.local.json'),
    );
    folders.push(projectDir);
    // The CLI reads CLAUDE.md (and CLAUDE.local.md) from the working directory
    // and every directory above it.
    for (let dir = path.resolve(cwd); ; dir = path.dirname(dir)) {
      files.push(path.join(dir, 'CLAUDE.md'), path.join(dir, 'CLAUDE.local.md'));
      if (path.dirname(dir) === dir) break;
    }
  }
  const listed = await Promise.all(folders.flatMap((base) => [
    listConfigFolder(path.join(base, 'skills'), 'SKILL.md'),
    listConfigFolder(path.join(base, 'commands')),
    listConfigFolder(path.join(base, 'agents')),
    listConfigFolder(path.join(base, 'rules')),
  ]));
  const paths = [...files, ...listed.flat()];
  const times = await Promise.all(paths.map((file) => fs.stat(file).then((stat) => stat.mtimeMs, () => null)));
  return JSON.stringify(paths.map((file, index) => [file, times[index]]));
}

/**
 * A config folder and what one level down in it can change: each entry, and
 * for a skills folder each entry's `inner` file. Sorted, so the fingerprint
 * does not depend on listing order. A missing folder lists only itself.
 */
async function listConfigFolder(folder: string, inner?: string): Promise<string[]> {
  let names;
  try {
    names = await fs.readdir(folder);
  } catch {
    return [folder];
  }
  const entries = names.sort().map((name) => path.join(folder, name));
  return [folder, ...entries, ...(inner ? entries.map((entry) => path.join(entry, inner)) : [])];
}

/**
 * Whether lines written to a transcript after `offset` show that another
 * process continued the conversation: a user or assistant line the resident
 * process did not report on its stream, or a `continued-in` record (the
 * terminal moved the session to a background job). Measured: a terminal
 * `claude -p --resume` appends its turn to the same file, and the stream
 * reports the uuid of every assistant line the process itself writes; its
 * own prompt lines are written before the turn ends, so before `offset`.
 */
async function transcriptWrittenByAnother(transcriptPath: string, offset: number, ownUuids: Set<string>): Promise<boolean> {
  let content;
  try {
    const handle = await fs.open(transcriptPath, 'r');
    try {
      const { size } = await handle.stat();
      // A file that shrank was rewritten, which no idle process does.
      if (size < offset) return true;
      const buffer = Buffer.alloc(size - offset);
      await handle.read(buffer, 0, buffer.length, offset);
      content = buffer.toString('utf8');
    } finally {
      await handle.close();
    }
  } catch (error) {
    console.warn('[Claude SDK] Could not read the transcript to check for another writer:', (error as { message?: string })?.message || error);
    return false;
  }
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (entry?.type === 'continued-in') return true;
    if ((entry?.type === 'user' || entry?.type === 'assistant') && !ownUuids.has(entry.uuid)) return true;
  }
  return false;
}

function resolveCandidateClaudeTranscriptPath(
  context: ProviderRuntimeContext,
  appSessionId: string | undefined,
  nativeSessionId: string | null,
  cwd: string | undefined,
): string | null {
  const indexed = appSessionId ? context.resolveTranscriptPath?.(appSessionId) : null;
  if (indexed) {
    return indexed;
  }
  if (!nativeSessionId || !cwd || !/^[a-zA-Z0-9_-]+$/.test(nativeSessionId)) {
    return null;
  }
  const encodedProjectPath = cwd.replace(/[^a-zA-Z0-9-]/g, '-');
  return path.join(getClaudeConfigDir(), 'projects', encodedProjectPath, `${nativeSessionId}.jsonl`);
}

function readClaudeTranscriptByteLength(transcriptPath: string | null): number {
  if (!transcriptPath) return 0;
  try {
    return statSync(transcriptPath).size;
  } catch {
    return 0;
  }
}

async function hasClaudeUserTurnAfterOffset(transcriptPath: string, offset: number): Promise<boolean> {
  let content = '';
  try {
    const handle = await fs.open(transcriptPath, 'r');
    try {
      const { size } = await handle.stat();
      if (size <= offset) return false;
      const buffer = Buffer.alloc(size - offset);
      await handle.read(buffer, 0, buffer.length, offset);
      content = buffer.toString('utf8');
    } finally {
      await handle.close();
    }
  } catch {
    return false;
  }
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let entry: Record<string, unknown> | null = null;
    try {
      entry = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (entry?.type === 'user' && entry.isMeta !== true) {
      return true;
    }
  }
  return false;
}

const TOOLS_REQUIRING_INTERACTION = new Set<string>(['AskUserQuestion', 'ExitPlanMode']);

// How long a turn that ended with steered messages still unread waits for the
// follow-up turn the CLI starts for them (upstream #1760). It starts at once;
// the grace only covers a CLI that drops them instead.
const STEER_FOLLOW_UP_GRACE_MS = 30 * 1000;

// Ultracode is a session-scoped setting rather than an SDK effort level: it pairs xhigh
// effort with standing dynamic-workflow orchestration, and the CLI only honours it when
// Workflows are enabled. The catalog offers it as an effort choice for the picker, so the
// selection is translated back into the two options the SDK actually understands here.
const ULTRACODE_SDK_EFFORT = 'xhigh';

/** An effort selection after catalog validation: a CLI level, or the ultracode session setting. */
type ClaudeResolvedEffort = EffortLevel | typeof CLAUDE_ULTRACODE_EFFORT;

/**
 * Writes the resolved effort choice onto the SDK options, expanding `ultracode` into the
 * xhigh effort level plus the session-scoped settings it requires.
 */
function applyClaudeEffort(sdkOptions: ClaudeSdkOptions, resolvedEffort: ClaudeResolvedEffort | undefined): void {
  if (!resolvedEffort) {
    return;
  }

  if (resolvedEffort !== CLAUDE_ULTRACODE_EFFORT) {
    sdkOptions.effort = resolvedEffort;
    return;
  }

  sdkOptions.effort = ULTRACODE_SDK_EFFORT;
  sdkOptions.settings = {
    ...(sdkOptions.settings && typeof sdkOptions.settings === 'object' ? sdkOptions.settings : {}),
    ultracode: true,
    enableWorkflows: true
  } as Options['settings'];
}

const CLAUDE_CLI_EFFORT_LEVELS = new Set<string>(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * The catalog entry whose effort tiers a model is checked against: the exact id, or the base
 * entry for a 1M alias an older session saved (`opus[1m]` -> `opus`), since the CLI's base
 * aliases now run at 1M context themselves.
 */
function findEffortCatalogOption(model: string | undefined, catalog: ProviderModelsDefinition | null | undefined) {
  const options = catalog?.OPTIONS || [];
  const exact = options.find((option) => option.value === model);
  if (exact || typeof model !== 'string' || !model.endsWith('[1m]')) return exact || null;
  return options.find((option) => option.value === model.slice(0, -'[1m]'.length)) || null;
}

/**
 * Validates the effort against the model's catalog entry. A model with no entry (an older
 * session's `opusplan`, a custom id) has no tiers to check, so a plain CLI level passes
 * through: measured on 2.1.303, `--effort high` with a model that has no tiers runs normally.
 *
 * Used by the models facet and `mapCliOptionsToSDK` when building a turn's SDK options.
 */
export function resolveClaudeEffort(
  model: string | undefined,
  effort: unknown,
  catalog: ProviderModelsDefinition | null | undefined,
): ClaudeResolvedEffort | undefined {
  const option = findEffortCatalogOption(model, catalog);
  if (option) {
    // `resolveModelEffort` returns a catalog-validated tier string, which on
    // Claude is always one of the CLI's effort levels or `ultracode`.
    return resolveModelEffort(option.value, effort, catalog) as ClaudeResolvedEffort | undefined;
  }
  return typeof effort === 'string' && CLAUDE_CLI_EFFORT_LEVELS.has(effort)
    ? effort as EffortLevel
    : undefined;
}

function createRequestId(): string {
  if (typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return crypto.randomBytes(16).toString('hex');
}

/**
 * Parks one tool-permission request until the client answers, the run cancels
 * it, or the timeout fires (timeoutMs 0 = wait indefinitely, for interactive
 * tools). Resolves null on timeout, `{ cancelled: true }` on abort.
 */
function waitForToolApproval(requestId: string, options: ApprovalWaitOptions = {}): Promise<ApprovalDecision | null> {
  const { timeoutMs = TOOL_APPROVAL_TIMEOUT_MS, signal, onCancel, metadata } = options;

  return new Promise(resolve => {
    let settled = false;

    const finalize = (decision: ApprovalDecision | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(decision);
    };

    let timeout: NodeJS.Timeout | undefined;

    const cleanup = () => {
      pendingToolApprovals.delete(requestId);
      if (timeout) clearTimeout(timeout);
      if (signal && abortHandler) {
        signal.removeEventListener('abort', abortHandler);
      }
    };

    // timeoutMs 0 = wait indefinitely (interactive tools)
    if (timeoutMs > 0) {
      timeout = setTimeout(() => {
        onCancel?.('timeout');
        finalize(null);
      }, timeoutMs);
    }

    const abortHandler = () => {
      onCancel?.('cancelled');
      finalize({ cancelled: true });
    };

    if (signal) {
      if (signal.aborted) {
        onCancel?.('cancelled');
        finalize({ cancelled: true });
        return;
      }
      signal.addEventListener('abort', abortHandler, { once: true });
    }

    const resolver: ApprovalResolver = (decision) => {
      finalize(decision);
    };
    // Lets the run that raised this request take it down when its process ends.
    resolver._cancel = (reason) => {
      onCancel?.(reason);
      finalize({ cancelled: true });
    };
    // Attach metadata for getPendingApprovalsForSession lookup
    if (metadata) {
      Object.assign(resolver, metadata);
    }
    pendingToolApprovals.set(requestId, resolver);
  });
}

/**
 * Retracts every request a finished run left unanswered. An interactive tool
 * (a question, a plan) waits without a timeout, and a subagent's request
 * outlives the turn that spawned it; when the process exits nobody can answer,
 * and the page would keep the card for ever.
 */
function cancelRunApprovals(runToken: symbol): void {
  for (const resolver of [...pendingToolApprovals.values()]) {
    if (resolver._runToken === runToken) {
      resolver._cancel?.('cancelled');
    }
  }
}

/** Settles one pending permission request with the client's answer. Used by the permission route through the runtime object. */
export function resolveToolApproval(requestId: string, decision: ApprovalDecision): void {
  const resolver = pendingToolApprovals.get(requestId);
  if (resolver) {
    resolver(decision);
  }
}

// Match stored permission entries against a tool + input combo.
// This only supports exact tool names and the Bash(command:*) shorthand
// used by the UI; it intentionally does not implement full glob semantics,
// introduced to stay consistent with the UI's "Allow rule" format.
/** Used by the tool-permission tests; the matcher itself only serves `canUseTool` below. */
export function matchesToolPermission(entry: string, toolName: string, input: unknown): boolean {
  if (!entry || !toolName) {
    return false;
  }

  // A rule saved as `Task` (the subagent tool's old name) must keep matching
  // the `Agent` the CLI asks about now, and the reverse.
  if (entry === toolName || canonicalClaudeSubagentToolName(entry) === canonicalClaudeSubagentToolName(toolName)) {
    return true;
  }

  const bashMatch = entry.match(/^Bash\((.+):\*\)$/);
  if (toolName === 'Bash' && bashMatch) {
    const allowedPrefix = bashMatch[1];
    let command = '';

    if (typeof input === 'string') {
      command = input.trim();
    } else if (input && typeof input === 'object' && typeof (input as { command?: unknown }).command === 'string') {
      command = ((input as { command: string }).command).trim();
    }

    if (!command) {
      return false;
    }

    return command.startsWith(allowedPrefix);
  }

  return false;
}

/** Maps the runtime's run options onto the SDK's own options for one process. Used by queryClaudeSDK. */
function mapCliOptionsToSDK(options: ClaudeRunOptions = {}): ClaudeSdkOptions {
  const { providerSessionId, cwd, toolsSettings, permissionMode, effort, resumeAnchorId, resumeFromScratch } = options;

  const sdkOptions = {} as ClaudeSdkOptions;

  // Forward all host env vars (e.g. ANTHROPIC_BASE_URL) to the subprocess.
  // Since SDK 0.2.113, options.env replaces process.env instead of overlaying it.
  // CLAUDE_CODE_ENTRYPOINT labels SDK sessions as this UI (upstream #1677);
  // a host value still wins, same as the Artifact default above.
  sdkOptions.env = { CLAUDE_CODE_ARTIFACT: '1', CLAUDE_CODE_ENTRYPOINT: 'claudecodeui', ...process.env, CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS: String(CLI_BG_WIND_DOWN_GRACE_MS) };
  // The managed execution bridge (user-scope MCP config) reads its caller's
  // session id from the environment; stdio MCP servers inherit the CLI's env.
  if (options.sessionId) {
    sdkOptions.env.CLOUDCLI_EXECUTION_SESSION = options.sessionId;
  }

  // Resolve the executable eagerly on Windows because the SDK uses raw child_process.spawn,
  // which does not reliably follow npm's shell wrappers like cross-spawn does.
  // When nothing resolves the option stays unset on purpose: the SDK then falls back to the
  // binary it ships, which beats handing it a bare `claude` that raw spawn can never launch.
  const claudeExecutablePath = resolveClaudeCodeExecutablePath(process.env.CLAUDE_CLI_PATH);
  if (claudeExecutablePath) {
    sdkOptions.pathToClaudeCodeExecutable = claudeExecutablePath;
  }

  if (cwd) {
    sdkOptions.cwd = cwd;
  }

  const settings = toolsSettings || {
    allowedTools: [],
    disallowedTools: [],
    skipPermissions: false
  };

  // Explicit `permissionMode` is authoritative (and pinned to `'default'` when
  // omitted because SDK 0.3.286+ otherwise defers to CLI settings' `defaultMode`).
  // Legacy `toolsSettings.skipPermissions` may only elevate when no explicit
  // `permissionMode` was supplied and `options.skipPermissions` was not forced false.
  const explicitPermissionMode = typeof permissionMode === 'string' && permissionMode.trim()
    ? (permissionMode.trim() as PermissionMode)
    : undefined;
  const legacySkipPermissions = options.skipPermissions === true
    || (options.skipPermissions !== false && settings.skipPermissions === true);
  sdkOptions.permissionMode = explicitPermissionMode
    ?? (legacySkipPermissions ? 'bypassPermissions' : 'default');

  let allowedTools = [...(settings.allowedTools || [])];

  if (sdkOptions.permissionMode === 'plan') {
    for (const tool of PLAN_MODE_TOOLS) {
      if (!allowedTools.includes(tool)) {
        allowedTools.push(tool);
      }
    }
  }

  sdkOptions.allowedTools = allowedTools;

  // Use the tools preset to make all default built-in tools available (including AskUserQuestion).
  // This was introduced in SDK 0.1.57. Omitting this preserves existing behavior (all tools available),
  // but being explicit ensures forward compatibility and clarity.
  sdkOptions.tools = { type: 'preset', preset: 'claude_code' };

  sdkOptions.disallowedTools = settings.disallowedTools || [];

  // "Default" in the picker means the CLI's own default, including the model
  // configured in settings or ANTHROPIC_MODEL. Passing the alias itself skips
  // that and asks for the account's default, which breaks custom gateways.
  const selectedModel = options.model || CLAUDE_PREDEFINED_MODELS.DEFAULT;
  sdkOptions.model = selectedModel === CLAUDE_PREDEFINED_MODELS.DEFAULT && options.configuredModel
    ? options.configuredModel
    : selectedModel;

  // Effort levels belong to the picked option; a configured model need not be in the catalog.
  applyClaudeEffort(sdkOptions, resolveClaudeEffort(
    selectedModel,
    effort,
    options.effortModels || CLAUDE_PREDEFINED_MODELS,
  ));

  if (options.streamsText) {
    sdkOptions.includePartialMessages = true;
  }

  const botSystemPrompt = typeof options.botSystemPrompt === 'string' && options.botSystemPrompt.trim()
    ? options.botSystemPrompt.trim()
    : undefined;
  sdkOptions.systemPrompt = botSystemPrompt
    ? {
        type: 'preset',
        preset: 'claude_code',
        append: botSystemPrompt,
      }
    : {
        type: 'preset',
        preset: 'claude_code',
      };

  sdkOptions.settingSources = ['project', 'user', 'local'];

  // The SDK resumes with the provider-native session id, never the app id.
  // `resumeFromScratch` is set when the very first prompt of a conversation was
  // edited: there is nothing before it to resume through, so the turn has to
  // start the conversation over instead.
  if (providerSessionId && !resumeFromScratch) {
    sdkOptions.resume = providerSessionId;

    // Editing an already-sent message re-runs the conversation truncated just
    // before it. `resumeSessionAt` is inclusive of the uuid it names, so the
    // caller resolves the last row to KEEP and passes that — never the edited
    // turn itself, which would leave the original prompt in context.
    if (resumeAnchorId) {
      sdkOptions.resumeSessionAt = resumeAnchorId;
    }
  }

  return sdkOptions;
}

/**
 * Lets go of the process an earlier run left holding a session open, so the
 * next turn can take the session over.
 *
 * Closing stdin is not enough on its own: the CLI's wind-down waits for the
 * background agents the process still has going — for up to the ceiling it
 * was started with (BG_WAIT_CEILING_MS) — so an abandoned process with an
 * agent outstanding would run next to the process that replaced it for as
 * long as the agent does, both appending to the same session file. Stop the
 * tasks first, while stdin is still open: the SDK drops control requests
 * written after stdin has ended, which is also why the interrupt a later
 * supersede sends to this process cannot do the job.
 *
 * The stops are not awaited — each request is written to the CLI before this
 * returns, and a reply is only missing when the process has already gone.
 */
function releaseHeldSession(sessionId: string): void {
  const held = getSession(sessionId);
  if (!held) {
    return;
  }
  for (const task of backgroundWork.activeTasks(sessionId)) {
    if (!task.taskId) {
      continue;
    }
    // A stop that cannot be delivered changes nothing about what happens
    // next: the process is on its way out either way. Guard the synchronous
    // call too, so a failing stop can never skip the release below.
    try {
      Promise.resolve(held.instance?.stopTask?.(task.taskId)).catch(() => {});
    } catch {
      // Same as a rejected stop.
    }
  }
  held.releaseInput?.();
}

/**
 * Adds a session to the active sessions map. Used by this runtime only.
 */
function addSession(
  sessionId: string,
  queryInstance: ClaudeQuery,
  writer: ClaudeWriter | null = null,
  releaseInput: (() => void) | null = null,
  turnHooks: Partial<ClaudeTurnHooks> = {},
): void {
  const existing = activeSessions.get(sessionId);
  // A different live instance under the same key means an earlier run was
  // superseded without being stopped (e.g. an abort that raced run setup and
  // found nothing to interrupt). Overwriting it here would strand its
  // generator forever — this map entry is the only handle for interrupting
  // it. Interrupt the captured old instance directly; its release must never
  // look up the new instance under this session id.
  const superseding = Boolean(
    existing && existing.status === 'active' && existing.instance && existing.instance !== queryInstance
  );
  if (superseding && existing) {
    supersededInstances.add(existing.instance);
    Promise.resolve()
      .then(() => existing.instance.interrupt())
      .catch((error) => {
        console.error(`Error interrupting superseded run for session ${sessionId}:`, (error as { message?: string })?.message || error);
      });
    releaseHeldSession(sessionId);
    // Whatever the superseded process had outstanding dies with it and will
    // never report, so the new run starts from an empty task set.
    backgroundWork.clear(sessionId);
  }
  const carried = superseding ? null : existing;
  activeSessions.set(sessionId, {
    instance: queryInstance,
    startTime: carried?.startTime || Date.now(),
    status: 'active',
    writer,
    // Re-registered mid-run once the provider session id lands; keep the closer.
    releaseInput: releaseInput || carried?.releaseInput || null,
    // A native side question in flight against this same instance carries
    // its count onto the new entry object; a superseded instance's count
    // dies with it (its question was aborted above).
    pendingNativeSideQuestions: carried?.pendingNativeSideQuestions || 0,
    releaseDeferred: carried?.releaseDeferred ?? false,
    isTurnInFlight: turnHooks.isTurnInFlight || carried?.isTurnInFlight || null,
    steerInput: turnHooks.steerInput || carried?.steerInput || null,
    continueTurn: turnHooks.continueTurn || carried?.continueTurn || null,
    withdrawPendingTurn: turnHooks.withdrawPendingTurn || carried?.withdrawPendingTurn || null,
    isResidentIdle: turnHooks.isResidentIdle || carried?.isResidentIdle || null,
    hasWork: turnHooks.hasWork || carried?.hasWork || null,
    writtenByAnotherWhileIdle: turnHooks.writtenByAnotherWhileIdle || carried?.writtenByAnotherWhileIdle || null,
    abortProcess: turnHooks.abortProcess || carried?.abortProcess || null
  });
  // The history reader reports a background agent as running or stopped by
  // whether this entry exists, and the cached history does not see this map.
  sessionHistoryCache.invalidate(sessionId);
}

/**
 * Removes a session from the active sessions map
 */
function removeSession(sessionId: string): void {
  activeSessions.delete(sessionId);
  // No process, no background work: anything still tracked was killed with it.
  backgroundWork.clear(sessionId);
  // See addSession: a page cached while the process was up still says
  // `running` for any agent that never reported back.
  sessionHistoryCache.invalidate(sessionId);
}

/**
 * Gets a session from the active sessions map. Null keys come from legacy
 * direct-API callers before their provider id is captured; no entry can ever
 * exist under one.
 */
function getSession(sessionId: string | null | undefined): ActiveClaudeSession | undefined {
  return sessionId == null ? undefined : activeSessions.get(sessionId);
}

/**
 * Gets all active session IDs
 */
function getAllSessions(): string[] {
  return Array.from(activeSessions.keys());
}

// How long streamed text is gathered before sending; avoids one frame per token.
const STREAMED_TEXT_FLUSH_MS = 50;

/**
 * Sends a reply's text while Claude writes it. The SDK emits text blocks both
 * piecemeal (`stream_event`) and whole (`assistant`); whole rows set
 * `replacesStreamedText` when `finishText()` reports anything was streamed.
 */
function createTextStreamer(sendText: (text: string, isStart: boolean) => void) {
  let pendingText = '';
  let isMidMessage = false;
  let isStart = true;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;

  const drop = () => {
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    pendingText = '';
  };

  return {
    read(event: Record<string, unknown> | undefined): void {
      if (event?.type === 'message_start' && isMidMessage) {
        drop();
        isStart = true;
        return;
      }
      const delta = event?.delta as { type?: unknown; text?: unknown } | undefined;
      if (event?.type !== 'content_block_delta' || delta?.type !== 'text_delta' || typeof delta.text !== 'string' || !delta.text) {
        return;
      }
      isMidMessage = true;
      pendingText += delta.text;
      flushTimer ??= setTimeout(() => {
        const text = pendingText;
        const startsMessage = isStart;
        drop();
        isStart = false;
        sendText(text, startsMessage);
      }, STREAMED_TEXT_FLUSH_MS);
    },
    finishText(): boolean {
      const wasStreamed = isMidMessage;
      drop();
      isMidMessage = false;
      isStart = true;
      return wasStreamed;
    },
    stop(): void {
      drop();
      isMidMessage = false;
      isStart = true;
    },
  };
}

/**
 * Transforms SDK messages to WebSocket format expected by frontend
 */
function transformMessage(sdkMessage: ClaudeStreamMessage): ClaudeStreamMessage {
  // Extract parent_tool_use_id for subagent tool grouping
  if (sdkMessage.parent_tool_use_id) {
    return {
      ...sdkMessage,
      parentToolUseId: sdkMessage.parent_tool_use_id
    };
  }
  return sdkMessage;
}

/**
 * True for the user bubble the SDK echoes for a subagent's own prompt.
 *
 * Subagent traffic carries `parent_tool_use_id`, so this echo lands in the main
 * thread and stacks a second copy of the prompt right below the Agent tool card
 * that already displays it. It also disappears on reload, because the transcript
 * keeps that turn in the subagent's sidechain rather than the session file.
 * Used by this runtime's stream loop and the transcript tests.
 */
export function isSubagentPromptEcho(message: unknown): boolean {
  const candidate = message as {
    role?: NormalizedMessage['role'];
    kind?: NormalizedMessage['kind'];
    parentToolUseId?: string | null;
  } | null | undefined;
  return Boolean(candidate?.parentToolUseId) && candidate?.role === 'user' && candidate?.kind === 'text';
}

function readNumber(value: unknown): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * The window a budget is measured against, in order: the one the SDK reported
 * for the session's model; the model's own window from local metadata (an
 * explicit `MODEL_CONTEXT_WINDOWS` entry, else the cached models.dev catalog);
 * the server-wide CONTEXT_WINDOW setting; and 160K as the last resort.
 *
 * The middle step matters for Claude Code behind an Anthropic-compatible
 * gateway: the SDK then reports no `modelUsage.contextWindow`, and a single
 * server-wide default would measure a 1M-token model against 160K.
 */
function resolveContextWindow(
  reportedContextWindow: number | null | undefined,
  modelId?: string | null,
): number {
  if (Number.isFinite(reportedContextWindow) && (reportedContextWindow as number) > 0) {
    return reportedContextWindow as number;
  }
  const inferredContextWindow = resolveModelContextWindow(modelId, {
    allowCatalog: isOpenCodeGateway(),
  });
  if (inferredContextWindow) {
    return inferredContextWindow;
  }
  return parseInt(process.env.CONTEXT_WINDOW ?? '', 10) || 160000;
}

/**
 * Reads the context window the SDK measured for the model that served a turn.
 *
 * `result.modelUsage` has one entry per model the turn billed, subagents'
 * included, so the entry has to be the main thread's model. Its key is the id
 * the CLI requested, which for a 1M variant carries a `[1m]` suffix that the
 * assistant rows' `message.model` lacks (`claude-sonnet-5-5[1m]` vs
 * `claude-sonnet-5-5`); newer CLIs also state the bare id as `canonicalModel`.
 */
function readReportedContextWindow(sdkMessage: unknown, mainModel: string | null): number | null {
  const streamMessage = sdkMessage as { type?: string; modelUsage?: Record<string, Record<string, unknown>> } | null;
  const modelUsage = streamMessage?.type === 'result' ? streamMessage.modelUsage : null;
  if (!modelUsage || typeof modelUsage !== 'object') {
    return null;
  }

  const reported = Object.entries(modelUsage).filter(
    ([, modelData]) => modelData && typeof modelData === 'object' && readNumber(modelData.contextWindow) > 0
  );
  const exactMatch = reported.find(([modelKey]) => modelKey === mainModel);
  const variantMatch = reported.find(([modelKey, modelData]) => (
    Boolean(mainModel)
    && (modelData.canonicalModel === mainModel || modelKey.replace(/\[[^\]]*\]$/, '') === mainModel)
  ));
  // A turn that billed a single model was served by it, whatever it is called.
  const entry = exactMatch ?? variantMatch ?? (reported.length === 1 ? reported[0] : null);
  return entry ? readNumber(entry[1].contextWindow) : null;
}

/**
 * Bounded probe for the SDK's live effective context window (`getContextUsage`).
 * Shares an in-flight control request, stops after the first positive answer,
 * and caps retries so an unsupported or failing CLI costs at most `maxAttempts`
 * requests per model.
 */
function createBoundedContextWindowProbe(
  readWindow: () => Promise<number | null>,
  onWindow: (windowSize: number) => void,
  maxAttempts = 2,
): () => Promise<void> {
  let attempts = 0;
  let inFlight: Promise<void> | null = null;
  let captured = false;

  return () => {
    if (inFlight) return inFlight;
    if (captured || attempts >= maxAttempts) return Promise.resolve();
    attempts += 1;
    inFlight = Promise.resolve()
      .then(readWindow)
      .then((windowSize) => {
        if (typeof windowSize === 'number' && Number.isFinite(windowSize) && windowSize > 0) {
          captured = true;
          onWindow(Math.round(windowSize));
        }
      })
      .catch(() => {
        // Control request unavailable or still warming up; retry once or fall back to `result.modelUsage`.
      })
      .finally(() => {
        inFlight = null;
      });
    return inFlight;
  };
}

/**
 * Builds a context-window budget from an Anthropic-shaped usage payload.
 *
 * `input_tokens + cache_read + cache_creation` is one request's whole prompt,
 * which is exactly what the context window holds at that moment.
 */
function buildTokenBudget(
  messageUsage: Record<string, unknown>,
  reportedContextWindow?: number | null,
  modelId?: string | null,
): TokenBudget {
  const directInputTokens = readNumber(messageUsage.input_tokens ?? messageUsage.inputTokens);
  const cacheCreationTokens = readNumber(messageUsage.cache_creation_input_tokens ?? messageUsage.cacheCreationInputTokens ?? messageUsage.cacheCreationTokens);
  const cacheReadTokens = readNumber(messageUsage.cache_read_input_tokens ?? messageUsage.cacheReadInputTokens ?? messageUsage.cacheReadTokens);
  const cacheTokens = cacheCreationTokens + cacheReadTokens;
  const inputTokens = directInputTokens + cacheTokens;
  const outputTokens = readNumber(messageUsage.output_tokens ?? messageUsage.outputTokens);
  const contextWindow = resolveContextWindow(reportedContextWindow, modelId);

  return {
    used: inputTokens + outputTokens,
    total: contextWindow,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    cacheTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

/**
 * Extracts the session's context-window usage from an SDK stream message.
 *
 * Only assistant messages describe the context window: each one reports the
 * prompt its own request carried. The turn-ending `result` is deliberately not
 * a source here — see `extractCumulativeTokenBudget`. Used by the stream loop
 * and the token-budget tests.
 */
export function extractTokenBudget(
  sdkMessage: unknown,
  reportedContextWindow?: number | null,
  modelId?: string | null,
): TokenBudget | null {
  if (!sdkMessage || typeof sdkMessage !== 'object') {
    return null;
  }
  const streamMessage = sdkMessage as ClaudeStreamMessage;

  // Subagent traffic (parent_tool_use_id set) reports the subagent's own
  // context window, not this session's — surfacing it makes the counter drop
  // to the subagent's number and bounce back on the next main-thread event.
  if (streamMessage.parent_tool_use_id) {
    return null;
  }

  // Only assistant messages carry Anthropic-shaped usage. System
  // task_progress/task_notification events have a top-level `usage` too, but
  // shaped {total_tokens, tool_uses, duration_ms} — reading Anthropic keys
  // off it yields an all-zero budget that flashes "0" in the composer.
  if (streamMessage.type !== 'assistant') {
    return null;
  }

  const messageUsage = streamMessage.message?.usage as unknown as Record<string, unknown> | undefined;
  if (!messageUsage || typeof messageUsage !== 'object') {
    return null;
  }

  return buildTokenBudget(messageUsage, reportedContextWindow, modelId);
}

/**
 * Last-resort budget read from a turn's `result` message.
 *
 * `result.usage` and `result.modelUsage` are the turn's *bill*: every request
 * the turn made, summed, including each subagent's. A turn that made four
 * requests therefore reports roughly four times the context the conversation
 * actually holds, so publishing it made the counter leap at the end of a turn
 * and fall back on the next assistant message — worst with subagents running,
 * whose requests inflate the sum without ever entering this session's context.
 *
 * It is still the only usage an SDK build that reports none per assistant
 * message ever emits, so it stays available for the caller to use when a turn
 * produced no assistant budget at all. Used by the stream loop as that
 * fallback and by the token-budget tests.
 */
export function extractCumulativeTokenBudget(
  sdkMessage: unknown,
  reportedContextWindow?: number | null,
  modelId?: string | null,
): TokenBudget | null {
  const streamMessage = sdkMessage as ClaudeStreamMessage | null | undefined;
  if (!streamMessage || typeof streamMessage !== 'object' || streamMessage.type !== 'result') {
    return null;
  }

  const usage = streamMessage.usage as unknown as Record<string, unknown> | undefined;
  if (usage && typeof usage === 'object') {
    return buildTokenBudget(usage, reportedContextWindow, modelId);
  }

  const modelUsage = streamMessage.modelUsage as unknown as Record<string, Record<string, unknown>> | undefined;
  if (!modelUsage || typeof modelUsage !== 'object') {
    return null;
  }

  // Fallback for older SDK messages with only modelUsage
  const modelKey = Object.keys(modelUsage)[0];
  const modelData = modelUsage[modelKey];

  if (!modelData || typeof modelData !== 'object') {
    return null;
  }

  const inputTokens = readNumber(modelData.cumulativeInputTokens ?? modelData.inputTokens);
  const outputTokens = readNumber(modelData.cumulativeOutputTokens ?? modelData.outputTokens);
  const totalUsed = inputTokens + outputTokens;
  const contextWindow = resolveContextWindow(reportedContextWindow, modelId);

  return {
    used: totalUsed,
    total: contextWindow,
    inputTokens,
    outputTokens,
    breakdown: {
      input: inputTokens,
      output: outputTokens,
    },
  };
}

// The whole-assistant-output regex a turn must match to count as a
// notification-only acknowledgement. The engine tells the model to answer
// injected task-notifications with this placeholder when no action is needed.
const NO_RESPONSE_PLACEHOLDER_RE = /^no response requested\.?$/i;

/**
 * True when an SDK user message is an engine-injected task notification.
 *
 * On resume, the CLI reconciles the transcript and injects a user frame whose
 * text starts with `<task-notification>` for background tasks that ended
 * without a completion record (killed at teardown, orphaned across CLI
 * processes). Detecting it at the runtime layer (instead of relying on the
 * sessions normalizer) keeps the swallowed-prompt detection self-contained.
 * Used by the stream loop and the idle-resend tests.
 */
export function isTaskNotificationUserMessage(sdkMessage: unknown): boolean {
  const streamMessage = sdkMessage as ClaudeStreamMessage | null | undefined;
  if (!streamMessage || streamMessage.type !== 'user') {
    return false;
  }
  const content = streamMessage.message?.content;
  let text = '';
  if (typeof content === 'string') {
    text = content;
  } else if (Array.isArray(content)) {
    text = content
      .filter((block): block is Extract<typeof block, { type: 'text' }> => block?.type === 'text')
      .map((block) => block.text || '')
      .join('\n');
  }
  return text.trimStart().startsWith('<task-notification>');
}

/**
 * True when a turn's whole assistant output is the notification placeholder.
 * Markdown emphasis wrappers are stripped so `*No response requested.*`
 * still matches.
 */
function isNoResponsePlaceholder(text: string): boolean {
  const stripped = String(text || '').trim().replace(/^[\s*_`]+|[\s*_`]+$/g, '');
  return NO_RESPONSE_PLACEHOLDER_RE.test(stripped);
}

/**
 * True when a turn swallowed the user's prompt and must be re-sent.
 *
 * When the CLI injects a task-notification into the same turn as the user's
 * prompt, the model can answer only the notification ("No response
 * requested.") and end the turn, leaving the prompt unacted upon. All four
 * conditions together are required: with no notification present, a short
 * placeholder-like reply is a legitimate answer to a prompt like "don't
 * reply"; with any tool call, the turn did act on something.
 *
 * Consumed by queryClaudeSDK to trigger its one-shot idle-turn resend.
 * Used by the runtime and the idle-resend tests.
 */
export function shouldResendPromptForIdleTurn({ hasPrompt, sawTaskNotification, assistantText, toolUseCount }: {
  hasPrompt: boolean;
  sawTaskNotification: boolean;
  assistantText: string;
  toolUseCount: number;
}): boolean {
  return Boolean(
    hasPrompt
    && sawTaskNotification
    && toolUseCount === 0
    && isNoResponsePlaceholder(assistantText)
  );
}

/**
 * Builds the SDK user messages for one turn.
 *
 * Always returns SDKUserMessage records rather than a bare string: a string
 * prompt makes the SDK flag the query as single-turn and close stdin the moment
 * the turn's `result` arrives, which kills the CLI's background tasks. Plain
 * text turns carry string content; turns with image attachments carry the
 * prompt text plus one base64 `image` block per attachment (read from the
 * global `~/.cloudcli/assets` folder).
 */
async function buildPromptMessages(command: string, images: unknown, files: unknown, cwd: string | undefined): Promise<SDKUserMessage[]> {
  const promptWithFiles = appendFilesInputTag(command, files);
  const content = normalizeImageDescriptors(images).length === 0
    ? promptWithFiles
    : await buildClaudeUserContent(promptWithFiles, images, cwd);

  return [{
    type: 'user',
    message: {
      role: 'user',
      // The SDK's MessageParam blocks are structurally compatible with the
      // image-content blocks the shared attachment module builds.
      content: content as SDKUserMessage['message']['content']
    },
    parent_tool_use_id: null,
    timestamp: new Date().toISOString()
  }];
}

/**
 * The text a turn's prompt offers for naming the session, or null when it
 * offers none.
 *
 * The engine declines to name a session from a slash command, so
 * `/archify 生成一下 core 的整体架构图` is named from what follows the command,
 * and a command without arguments (`/compact`) from nothing. What counts as a
 * command mirrors the engine's own check: after leading whitespace, a `/`
 * followed by a name the process lists in its `init` `slash_commands`, read
 * either as the leading `[A-Za-z0-9:_-]` run or as the text up to the first
 * whitespace. Anything else, such as `/tmp 里面的日志` or an absolute path, is
 * kept as typed; so is every prompt when the process listed no commands.
 */
function sessionTitleSource(command: unknown, slashCommands: Set<string>): string | null {
  if (typeof command !== 'string') return null;
  const text = stripBotContextEnvelopeText(command).trimStart();
  if (!text) return null;
  if (!text.startsWith('/')) return text.trim() || null;
  const body = text.slice(1);
  const leadingName = body.match(/^[A-Za-z0-9:_-]+/)?.[0];
  const firstWord = body.split(/\s/, 1)[0];
  const name = [leadingName, firstWord].find((candidate) => candidate && slashCommands.has(candidate));
  if (!name) return text.trim() || null;
  return body.slice(name.length).trim() || null;
}

/**
 * Wraps prompt messages in an async iterable that yields them and then parks.
 *
 * The SDK closes the CLI's stdin as soon as its input iterable is exhausted (and
 * immediately on `result` for string prompts). The CLI reads that EOF as the end
 * of the run and kills anything still going in the background, so the iterable
 * has to stay pending until we actually want the process gone.
 *
 * `push` writes a later turn's messages into the same stdin: the CLI takes
 * them as a new turn of the same process, so background work it is running
 * outlives the turn that started it.
 */
function createHeldPromptStream(messages: SDKUserMessage[], onConsumed?: () => void): HeldPromptStream {
  const entries = (more: Array<SDKUserMessage | (SDKUserMessage & { priority?: string })>, consumed?: () => void) => more.map((message, index) => ({
    message, consumed: index === more.length - 1 ? consumed : undefined,
  }));
  const queue = entries(messages, onConsumed);
  let wake: (() => void) | null = null;
  let released = false;

  const stream = (async function* () {
    for (;;) {
      while (queue.length > 0) {
        const next = queue.shift()!;
        yield next.message;
        // yield 恢复说明 SDK 已消费输入并继续读取下一条；
        // 仅加入内存队列时不能清除页面的排队卡。
        next.consumed?.();
      }
      // Keeps stdin open — the CLI stays alive until release() is called.
      if (released) return;
      await new Promise<void>((resolve) => { wake = resolve; });
      wake = null;
    }
  })();

  return {
    stream,
    release: () => { released = true; wake?.(); },
    push: (more: SDKUserMessage | (SDKUserMessage & { priority?: string }) | Array<SDKUserMessage | (SDKUserMessage & { priority?: string })>, consumed) => {
      if (released) return false;
      const list = Array.isArray(more) ? more : [more];
      queue.push(...entries(list, consumed));
      wake?.();
      return true;
    },
  };
}

type ClaudeMcpServerMap = Record<string, NonNullable<Options['mcpServers']>[string]>;

/**
 * Merges server-injected per-session dynamic MCP servers (e.g. `cloudcli-bot`)
 * onto a shallow copy of `~/.claude.json`'s configured servers without mutating
 * disk config. Later dynamic entries override same-named user entries.
 *
 * Consumed by `prepareTurnInputs` and Claude session-MCP unit tests.
 */
export function mergeClaudeSessionMcpServers(
  configuredServers: ClaudeMcpServerMap | null | undefined,
  extraServers: readonly SessionDynamicMcpServer[] | undefined,
): ClaudeMcpServerMap | undefined {
  const merged: ClaudeMcpServerMap = configuredServers ? { ...configuredServers } : {};
  if (Array.isArray(extraServers)) {
    for (const extra of extraServers) {
      if (!extra?.name?.trim()) {
        continue;
      }
      if (extra.type === 'stdio') {
        merged[extra.name] = {
          type: 'stdio',
          command: extra.command,
          args: [...extra.args],
          ...(extra.env ? { env: { ...extra.env } } : {}),
          ...(typeof extra.alwaysLoad === 'boolean' ? { alwaysLoad: extra.alwaysLoad } : {}),
        };
      } else if (extra.type === 'http') {
        merged[extra.name] = {
          type: 'http',
          url: extra.url,
          ...(extra.headers ? { headers: { ...extra.headers } } : {}),
          ...(typeof extra.alwaysLoad === 'boolean' ? { alwaysLoad: extra.alwaysLoad } : {}),
        };
      }
    }
  }
  return Object.keys(merged).length > 0 ? merged : undefined;
}

/**
 * The SDK options and stdin messages for one turn, as the run would start a
 * process with them. Shared by a fresh run and by the check whether a held
 * process can take the turn instead.
 */
async function prepareTurnInputs(
  command: string,
  options: ClaudeRunOptions,
  context: ProviderRuntimeContext,
  providerSessionId: string | null,
): Promise<ClaudeTurnPreparation> {
  const resolvedModel = await context.resolveResumeModel(options.sessionId, options.model);
  let effortModels = CLAUDE_PREDEFINED_MODELS;
  try {
    effortModels = await context.getProviderModels();
  } catch (error) {
    console.warn('[Claude SDK] Unable to load provider models for effort validation:', error);
  }

  const sdkOptions = mapCliOptionsToSDK({
    ...options,
    providerSessionId,
    model: resolvedModel || options.model,
    configuredModel: await readClaudeConfiguredModel(options.cwd),
    effortModels,
  });

  const mcpServers = await loadMcpConfig(options.cwd);
  const mergedMcpServers = mergeClaudeSessionMcpServers(mcpServers, options.sessionMcpServers);
  if (mergedMcpServers) {
    sdkOptions.mcpServers = mergedMcpServers;
  }

  // Every turn uses streaming input so stdin stays open past the turn's
  // `result`. The message list is reusable, but each query attempt needs its
  // own stream because an async generator cannot be replayed once consumed.
  const promptMessages = await buildPromptMessages(command, options.images, options.files, options.cwd);
  const baseAllowedTools = [...(options.toolsSettings?.allowedTools || [])];
  const modelOption = findEffortCatalogOption(sdkOptions.model, effortModels);
  return {
    sdkOptions,
    promptMessages,
    baseAllowedTools,
    compatibilityKey: heldProcessCompatibilityKey(sdkOptions, baseAllowedTools),
    configFingerprint: await readClaudeConfigFingerprint(options.cwd),
    // Whether the model takes an effort at all; the CLI ignores one for a
    // model that does not (measured: no `output_config` after `setModel('haiku')`).
    // A model with no catalog entry is assumed to, as `resolveClaudeEffort` does.
    modelTakesEffort: modelOption ? Boolean(modelOption.effort?.values?.length) : true,
  };
}

/**
 * What a held process must share with a turn to take it: everything fixed at
 * process start. The model, permission mode and effort are left out because a
 * held process switches them (`setModel`, `setPermissionMode`,
 * `applyFlagSettings({ effortLevel })`); the resume id is left out because it
 * is the session the process already runs. The configuration files it read at
 * start (`readClaudeConfigFingerprint`) are compared separately, and only for
 * an idle-resident process: one held for background work keeps that work
 * running rather than restart for a CLAUDE.md edit.
 */
function heldProcessCompatibilityKey(sdkOptions: ClaudeSdkOptions, baseAllowedTools: string[]): string {
  const {
    model: _model, permissionMode: _permissionMode, effort: _effort, allowedTools: _allowedTools,
    resume: _resume, env: _env, hooks: _hooks, canUseTool: _canUseTool, abortController: _abortController,
    ...fixedAtStart
  } = sdkOptions;
  // Plan mode's own additions to `allowedTools` follow the permission mode,
  // so only the user's list counts.
  return JSON.stringify({ ...fixedAtStart, allowedTools: baseAllowedTools });
}

/**
 * Loads MCP server configurations from ~/.claude.json
 */
async function loadMcpConfig(cwd: string | undefined): Promise<Record<string, NonNullable<Options['mcpServers']>[string]> | null> {
  try {
    const claudeConfigPath = path.join(os.homedir(), '.claude.json');

    // Check if config file exists
    try {
      await fs.access(claudeConfigPath);
    } catch {
      // File doesn't exist, return null
      // No config file
      return null;
    }

    // Read and parse config file
    let claudeConfig;
    try {
      const configContent = await fs.readFile(claudeConfigPath, 'utf8');
      claudeConfig = JSON.parse(configContent);
    } catch (error) {
      console.error('Failed to parse ~/.claude.json:', (error as { message?: string }).message);
      return null;
    }

    // Extract MCP servers (merge global and project-specific)
    let mcpServers: Record<string, NonNullable<Options['mcpServers']>[string]> = {};

    // Add global MCP servers
    if (claudeConfig.mcpServers && typeof claudeConfig.mcpServers === 'object') {
      mcpServers = { ...claudeConfig.mcpServers };
      // Global MCP servers loaded
    }

    // Add/override with project-specific MCP servers
    if (claudeConfig.claudeProjects && cwd) {
      const projectConfig = claudeConfig.claudeProjects[cwd];
      if (projectConfig && projectConfig.mcpServers && typeof projectConfig.mcpServers === 'object') {
        mcpServers = { ...mcpServers, ...projectConfig.mcpServers };
        // Project MCP servers merged
      }
    }

    // Return null if no servers found
    if (Object.keys(mcpServers).length === 0) {
      return null;
    }
    return mcpServers;
  } catch (error) {
    console.error('Error loading MCP config:', (error as { message?: string }).message);
    return null;
  }
}

/**
 * Executes a Claude query using the SDK.
 *
 * Settles when the turn's process exits, or as soon as it goes idle-resident
 * after the turn: the process then waits for the session's next turn on its
 * own, and the caller has nothing more to wait for. Used by the chat gateway
 * through the provider registry (`claudeRuntime.run`) and the resident tests.
 */
export async function queryClaudeSDK(
  command: string,
  options: ClaudeRunOptions = {},
  ws: ClaudeWriter,
  context: ProviderRuntimeContext,
): Promise<void> {
  if (refusedByClosedAdmission(options, ws)) return undefined;
  let wentIdle!: () => void;
  const idle = new Promise<void>((resolve) => { wentIdle = resolve; });
  return Promise.race([runClaudeProcess(command, options, ws, context, wentIdle), idle]);
}

/**
 * Refuses a turn in a conversation that is being archived or deleted, with an
 * error and the run's terminal `complete`. Checked on entry and again right
 * before a new process would start, since a turn can wait on file reads in
 * between.
 */
function refusedByClosedAdmission(options: ClaudeRunOptions, ws: ClaudeWriter): boolean {
  if (!options.sessionId || !closedAdmissions.has(options.sessionId)) return false;
  ws.send(createNormalizedMessage({ kind: 'error', content: 'The Claude conversation is being closed and cannot take another message.', sessionId: options.sessionId, provider: 'claude' }));
  ws.send(createCompleteMessage({ provider: 'claude', sessionId: options.sessionId, exitCode: 1 }));
  return true;
}

/**
 * The transcript a session that just restarted will write.
 *
 * Claude keeps every session of one project as `<projectDir>/<sessionId>.jsonl`,
 * and a session restarted because its first prompt was edited runs in the same
 * cwd as the transcript it supersedes — so the project directory is the one
 * that transcript already lives in. Null when the row has no transcript yet;
 * the filesystem watcher then fills the path in once the file appears.
 */
function replacementTranscriptPath(
  context: ProviderRuntimeContext,
  sessionId: string | undefined,
  providerSessionId: string,
): string | null {
  const currentPath = sessionId ? context.resolveTranscriptPath?.(sessionId) : null;
  if (!currentPath) {
    return null;
  }

  const projectDirectory = path.dirname(currentPath);
  return projectDirectory && projectDirectory !== '.' ? path.join(projectDirectory, `${providerSessionId}.jsonl`) : null;
}

/**
 * Runs one turn on a new CLI process, or hands it to the session's held one,
 * and keeps that process going for as long as it is held or resident.
 */
async function runClaudeProcess(
  command: string,
  options: ClaudeRunOptions,
  ws: ClaudeWriter,
  context: ProviderRuntimeContext,
  onResidentIdle: () => void,
): Promise<void> {
  const { sessionId } = options;
  // Rebound, with `command`, `options` and `ws`, when a later turn of the
  // session continues on this run's held process (see `continueTurn`).
  let sessionSummary = options.sessionSummary;
  // Identifies this run's pending approvals, so its end can retract them.
  const runToken = Symbol('claude-run');
  // Callers pass the stable app session id; the SDK only understands the
  // provider-native id recorded on the session row.
  // Upstream #1956 nulls this id under `resumeFromScratch`, but this fork's
  // first-prompt-edit rebinding detects the replacement in-stream and requires
  // the previous id to stay non-null (see the `replacesProviderSession`
  // capture below and `repointSessionToProviderSession`).
  const providerSessionId = context.resolveProviderSessionId(sessionId);
  if (options.strictResume === true) {
    if (!providerSessionId) {
      throw new AppError(`Claude strict resume failed: no native session is bound to "${sessionId ?? 'unknown'}".`, {
        code: 'PROVIDER_SESSION_LOST',
        statusCode: 409,
      });
    }
    const transcriptPath = sessionId ? context.resolveTranscriptPath?.(sessionId) : null;
    if (transcriptPath) {
      let exists = false;
      try {
        exists = statSync(transcriptPath).isFile();
      } catch {
        exists = false;
      }
      if (!exists) {
        throw new AppError(`Claude strict resume failed: transcript file is missing for "${providerSessionId}".`, {
          code: 'PROVIDER_SESSION_LOST',
          statusCode: 409,
        });
      }
    }
  }
  // Provider-native id as the SDK reports it (starts as the resume id, or is
  // captured from the stream for brand-new sessions).
  let capturedSessionId: string | null = providerSessionId;
  let sessionCreatedSent = false;
  // Process-map key: the app session id when the caller supplied one, else
  // the provider-native id once captured (legacy/direct API callers).
  const sessionKey = (): string | null => sessionId || capturedSessionId || null;

  const emitNotification = (event: ReturnType<typeof createNotificationEvent>) => {
    notifyUserIfEnabled({
      userId: ws?.userId || null,
      event
    });
  };

  // Closes the held stdin stream so the CLI can wind down. Replaced once the
  // stream exists; the finally block calls it no matter how the run ends.
  let releasePromptStream: (isIdleCeiling?: boolean) => void = () => {};
  let idleReleaseTimer: NodeJS.Timeout | null = null;
  let wakeupCardTimer: NodeJS.Timeout | null = null;
  // The client is told the turn is over as soon as `result` lands, even though
  // the process lingers, so the UI never waits out the idle hold.
  let turnCompleteSent = false;
  // True while the process is being held open for background work, so a later
  // `result` can be recognised as that work reporting back.
  let heldForBackgroundWork = false;
  // Idle residency: the turn ended with nothing outstanding and the process
  // waits for the session's next turn. `idleTranscriptOffset` is the
  // transcript's byte length when it went idle, for telling another writer's
  // lines from its own (`ownEntryUuids`, the uuids it reported on its stream).
  let residentIdle = false;
  let residentIdleTimer: NodeJS.Timeout | null = null;
  let idleTranscriptOffset: number | null = null;
  const ownEntryUuids = new Set<string>();
  // The idle process a turn was handed to, so a stop that withdraws that turn
  // before it is written can put the process back to idle.
  let idleBeforeHandover = false;
  // Set once a turn publishes a budget read from an assistant message, so the
  // turn-ending `result` is only mined for usage when nothing better arrived.
  let assistantBudgetSent = false;
  // The window the SDK reported for this session's model (a resumed session
  // starts from the one its last run reported), the model the main thread's
  // assistant rows name, and the budget last published — re-sent with the
  // right total when the turn's `result` is the first to state the window.
  let reportedContextWindow = getReportedClaudeContextWindow(providerSessionId) ?? null;
  let mainThreadModel: string | null = null;
  let lastSentTokenBudget: TokenBudget | null = null;
  let streamLoopEnded = false;
  // Idle-turn detection: a resumed turn that only acknowledges an injected
  // task-notification ("No response requested.") leaves the user's prompt
  // unacted upon. Signals are collected across the stream and evaluated once
  // at the turn's `result`; when they all line up, the prompt is re-sent on a
  // fresh CLI process after this generator winds down.
  let turnSawTaskNotification = false;
  let turnAssistantText = '';
  let turnToolUseCount = 0;
  let pendingIdleResend = false;
  // Held-process continuation: whether stdin was closed (the process is on its
  // way out and takes no more turns), whether the CLI is inside a turn of its
  // own (between `init` and `result`), the later turn waiting for that turn to
  // end, and the continued turns' callers waiting for their `result`.
  let inputReleased = false;
  let cliTurnActive = false;
  let pendingTurn: PendingHeldTurn | null = null;
  let turnSawInputEcho = false;
  let turnPersistedReported = false;
  let turnBaselineTranscriptOffset = readClaudeTranscriptByteLength(
    resolveCandidateClaudeTranscriptPath(context, sessionId, providerSessionId, options.cwd || options.projectPath),
  );
  const reportTurnInputPersisted = async (): Promise<void> => {
    if (turnPersistedReported) return;
    turnPersistedReported = true;
    if (typeof options.onUserInputPersisted !== 'function') return;
    if (!capturedSessionId) {
      options.onUserInputPersisted(false);
      return;
    }
    const candidatePath = resolveCandidateClaudeTranscriptPath(
      context,
      sessionId,
      capturedSessionId,
      options.cwd || options.projectPath,
    );
    if (candidatePath && await hasClaudeUserTurnAfterOffset(candidatePath, turnBaselineTranscriptOffset)) {
      options.onUserInputPersisted(true);
      return;
    }
    if (context.createQuery && (!candidatePath || readClaudeTranscriptByteLength(candidatePath) === 0)) {
      options.onUserInputPersisted(turnSawInputEcho);
      return;
    }
    options.onUserInputPersisted(false);
  };
  const turnResolvers: TurnResolve[] = [];
  const resolveTurns = () => {
    for (const resolveTurn of turnResolvers.splice(0)) resolveTurn();
  };

  // A process held open for background work takes the session's next turn
  // on the same stdin, so that work outlives the turn — as in the CLI. The
  // turn then belongs to that process's run, and this call only waits for it.
  const continued = await continueOnHeldProcess(command, options, ws, context, providerSessionId);
  if (continued) {
    return continued.turn;
  }
  if (refusedByClosedAdmission(options, ws)) return undefined;

  // Otherwise a new turn supersedes any earlier one still holding this
  // session's process open, so held runs cannot stack up across a conversation.
  const initialKey = sessionKey();
  if (initialKey) {
    // 续轮失败时保留后台任务，不能因为普通消息而自动停止任务。
    if (getSession(initialKey) && (backgroundWork.hasPending(initialKey) || getSession(initialKey)?.backgroundReplyPending)) {
      throw new AppError('Background work is still running; input will wait for a safe handover.', {
        code: 'PROVIDER_INPUT_DEFERRED', statusCode: 409,
      });
    }
    releaseHeldSession(initialKey);
  }

  let lastBroadcastHadTasks = false;
  let backgroundReplyPending = false;
  let lastBroadcastPending = false;
  const broadcastBackgroundTasks = () => {
    if (supersededInstances.has(queryInstance)) return;
    const key = sessionKey();
    const list = backgroundWork.activeTasks(key);
    lastBroadcastHadTasks = list.length > 0;
    lastBroadcastPending = backgroundWork.hasPending(key) || backgroundReplyPending;
    const session = getSession(key);
    if (session?.instance === queryInstance) session.backgroundReplyPending = backgroundReplyPending;
    ws?.send?.(createNormalizedMessage({
      kind: 'status',
      text: 'background_tasks',
      backgroundTasks: list,
      backgroundWorkPending: lastBroadcastPending,
      // 页面保留排队卡，直到 SDK 消费原进程下一轮的输入。
      backgroundWorkQueuesInput: true,
      sessionId: capturedSessionId || sessionId || null,
      provider: 'claude'
    }));
  };

  // A wakeup has no task-completion event. Retire its waiting card at the
  // acknowledged deadline, but leave stdin open for the reply it triggers.
  const scheduleWakeupCardExpiry = () => {
    if (wakeupCardTimer) clearTimeout(wakeupCardTimer);
    wakeupCardTimer = null;
    const key = sessionKey();
    const deadline = backgroundWork.nextWakeupAt(key);
    if (deadline === undefined) return;
    wakeupCardTimer = setTimeout(() => {
      wakeupCardTimer = null;
      if (supersededInstances.has(queryInstance)) return;
      if (backgroundWork.expireWakeups(key)) {
        backgroundReplyPending = true;
        broadcastBackgroundTasks();
      }
      scheduleWakeupCardExpiry();
    }, Math.min(Math.max(0, deadline - Date.now()), 2 ** 31 - 1));
    wakeupCardTimer.unref?.();
  };

  // Arms (or re-arms) the idle countdown that eventually closes stdin.
  const scheduleRelease = () => {
    if (idleReleaseTimer) {
      clearTimeout(idleReleaseTimer);
      idleReleaseTimer = null;
    }
    const holdMs = bgWaitCeilingMs();
    // 0 is the operator's explicit "wait indefinitely"; there is nothing to arm.
    if (holdMs <= 0) return;
    const hours = holdMs / 3_600_000;
    const waited = hours >= 1
      ? `${Math.round(hours * 10) / 10}h`
      : `${Math.max(1, Math.round(holdMs / 60_000))}m`;
    idleReleaseTimer = setTimeout(() => {
      idleReleaseTimer = null;
      // The ceiling forces the release through: a native side question the
      // CLI never answers must not hold the process (and its MCP servers)
      // forever.
      console.warn(`[Claude SDK] Background work in session ${sessionKey() ?? '<unknown>'} reported nothing for ${waited}; releasing the held process.`);
      ws?.send?.(createNormalizedMessage({
        kind: 'status',
        text: `Background work reported nothing for ${waited}; stopping it.`,
        sessionId: capturedSessionId || sessionId || null,
        provider: 'claude'
      }));
      releasePromptStream(true);
    }, Math.min(holdMs, 2 ** 31 - 1));
    // Never let the hold keep the server process alive on its own.
    idleReleaseTimer.unref?.();
  };

  // Hoisted above the try so the catch's cleanup can tell whether this run
  // still owns the activeSessions entry (or was superseded by a newer run).
  // Only read once assigned inside the try, or in paths guarded by the
  // superseded/aborted flags that imply assignment happened.
  let queryInstance!: ClaudeQuery;

  const textStreamer = createTextStreamer((text, isStart) => {
    if ((queryInstance && (abortedInstances.has(queryInstance) || supersededInstances.has(queryInstance)))) {
      return;
    }
    ws.send(createNormalizedMessage({
      kind: 'stream_delta',
      content: text,
      ...(isStart ? { startsStreamedText: true } : {}),
      sessionId: capturedSessionId || sessionId || null,
      provider: 'claude',
    }));
  });

  // Ends idle residency: the process takes a turn again, or is going away.
  const leaveResidentIdle = () => {
    if (!residentIdle) return;
    residentIdle = false;
    if (residentIdleTimer) {
      clearTimeout(residentIdleTimer);
      residentIdleTimer = null;
    }
    const key = sessionKey();
    unregisterIdleResident(key, queryInstance);
    // Idle means nothing was outstanding, so the run that follows starts
    // afresh as far as the history reader is concerned: an agent launched
    // before it can no longer report.
    const session = getSession(key);
    if (session?.instance === queryInstance) session.startTime = Date.now();
    if (key) sessionHistoryCache.invalidate(key);
  };

  try {
    // The key is fixed before `canUseTool` can widen `allowedTools` for a remembered grant.
    const { sdkOptions, promptMessages, compatibilityKey, configFingerprint } = await prepareTurnInputs(command, options, context, providerSessionId);
    // A full stop (one that gives up the process) closes stdin and aborts
    // this controller, so the SDK force-kills the CLI after its grace window.
    // A turn-only stop leaves it alone and keeps the background work.
    const abortController = new AbortController();
    sdkOptions.abortController = abortController;
    // What the process was started with, for the switches a continued turn makes.
    const startedWithEffort = sdkOptions.effort !== undefined;
    const startedInPlan = sdkOptions.permissionMode === 'plan';
    const startedWithBypass = sdkOptions.permissionMode === 'bypassPermissions';
    let currentEffort = sdkOptions.effort;

    sdkOptions.hooks = {
      Notification: [{
        matcher: '',
        hooks: [async (input) => {
          const raw = input as { message?: unknown } | undefined;
          const message = typeof raw?.message === 'string' ? raw.message : 'Claude requires your attention.';
          // Notifications are app-facing, so they carry the app session id.
          emitNotification(createNotificationEvent({
            provider: 'claude',
            sessionId: sessionId || capturedSessionId || null,
            kind: 'action_required',
            code: 'agent.notification',
            meta: { message, sessionName: sessionSummary },
            severity: 'warning',
            requiresUserAction: true,
            dedupeKey: `claude:hook:notification:${sessionId || capturedSessionId || 'none'}:${message}`
          }));
          return {};
        }]
      }]
    };

    // Caveat: in 'auto' and 'bypassPermissions' modes the SDK resolves approval
    // at the permission-mode step and skips this callback, so interactive tools
    // (AskUserQuestion, ExitPlanMode) won't reach the UI — the classifier/bypass
    // auto-approves them and the model acts on a generated answer. Move these
    // tools to a PreToolUse hook (runs before the mode check) if we need them
    // to work in those modes.
    // An MCP server asking the person for input mid-call ("elicitation"). The
    // CLI declares form and URL elicitation support to every server, and without
    // this callback the SDK answers each request with `decline` itself — the
    // server is told a person refused when nobody was shown anything. The
    // request takes the permission round trip so it reaches every attached tab,
    // survives a refresh and raises a notification. There is no timeout here:
    // the server keeps its own, and an abort arrives through the signal.
    // An unattended run (the agent API) has nobody to show the form to, so it
    // leaves the callback unset: the SDK then declines at once, rather than the
    // run waiting on an answer that cannot come.
    if (!options.unattended) {
      sdkOptions.onElicitation = async (request: ElicitationRequest, elicitationOptions: { signal: AbortSignal }) => {
        const requestId = createRequestId();
        const input = {
          serverName: request.serverName,
          message: request.message,
          mode: request.mode ?? 'form',
          requestedSchema: request.requestedSchema,
          url: request.url,
          elicitationId: request.elicitationId,
          title: request.title,
          displayName: request.displayName,
          description: request.description,
        };
        const serverLabel = request.displayName || request.serverName;
        ws.send(createNormalizedMessage({ kind: 'permission_request', requestId, toolName: MCP_ELICITATION_TOOL_NAME, input, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
        emitNotification(createNotificationEvent({
          provider: 'claude',
          sessionId: sessionId || capturedSessionId || null,
          kind: 'action_required',
          code: 'agent.notification',
          meta: { message: `${serverLabel} asks: ${request.message}`, sessionName: sessionSummary },
          severity: 'warning',
          requiresUserAction: true,
          dedupeKey: `claude:elicitation:${sessionId || capturedSessionId || 'none'}:${requestId}`
        }));

        const decision = await waitForToolApproval(requestId, {
          timeoutMs: 0,
          signal: elicitationOptions?.signal,
          metadata: {
            _sessionId: sessionId || capturedSessionId || null,
            _toolName: MCP_ELICITATION_TOOL_NAME,
            _input: input,
            _receivedAt: new Date(),
          },
          onCancel: (reason: string) => {
            ws.send(createNormalizedMessage({ kind: 'permission_cancelled', requestId, reason, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
          }
        });
        if (decision && !decision.cancelled) {
          // Same as canUseTool: retract the answered prompt on every attached tab.
          ws.send(createNormalizedMessage({ kind: 'permission_resolved', requestId, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
        }
        return toElicitationResult(decision ?? { cancelled: true }, request.mode);
      };
    }

    const subagentOrigins = createSubagentOriginTracker();
    sdkOptions.canUseTool = async (toolName, input, toolContext) => {
      const requiresInteraction = TOOLS_REQUIRING_INTERACTION.has(toolName);

      if (!requiresInteraction) {
        if (sdkOptions.permissionMode === 'bypassPermissions') {
          return { behavior: 'allow', updatedInput: input };
        }

        const isDisallowed = (sdkOptions.disallowedTools || []).some(entry =>
          matchesToolPermission(entry, toolName, input)
        );
        if (isDisallowed) {
          return { behavior: 'deny', message: 'Tool disallowed by settings' };
        }

        if (isAutoApprovedManagedMcpTool(toolName, input)) {
          return { behavior: 'allow', updatedInput: input };
        }

        const isAllowed = (sdkOptions.allowedTools || []).some(entry =>
          matchesToolPermission(entry, toolName, input)
        );
        if (isAllowed) {
          return { behavior: 'allow', updatedInput: input };
        }
      }

      const requestId = createRequestId();
      // The callback serves the main thread and every subagent alike; the
      // stream told us which card the asking call was made under.
      // (Observed live: the stream leads by a millisecond or so, but the two
      // travel separately, so a request that wins the race waits briefly.)
      await subagentOrigins.whenObserved(toolContext?.toolUseID, SUBAGENT_ORIGIN_WAIT_MS);
      const subagent = subagentOrigins.originOf(toolContext?.toolUseID);
      const requestContext = subagent ? { subagent } : undefined;
      ws.send(createNormalizedMessage({ kind: 'permission_request', requestId, toolName, input, context: requestContext, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));

      const decision = await waitForToolApproval(requestId, {
        timeoutMs: requiresInteraction ? 0 : undefined,
        signal: toolContext?.signal,
        metadata: {
          // Keyed by the app session id so `chat.subscribe` can look pending
          // approvals up directly; provider id only for legacy callers.
          _sessionId: sessionId || capturedSessionId || null,
          _toolName: toolName,
          _input: input,
          _context: requestContext,
          _runToken: runToken,
          _receivedAt: new Date(),
        },
        onCancel: (reason) => {
          ws.send(createNormalizedMessage({ kind: 'permission_cancelled', requestId, reason, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
        }
      });
      if (!decision) {
        return { behavior: 'deny', message: 'Permission request timed out' };
      }

      if (decision.cancelled) {
        return { behavior: 'deny', message: 'Permission request cancelled' };
      }

      // A client answered. Announce it on the run stream so the replay buffer
      // and every other attached tab drop the prompt — resolving happens over
      // the inbound socket only, so without this a mid-run page refresh
      // replays the `permission_request` with nothing to retract it and the
      // already-answered prompt resurrects.
      ws.send(createNormalizedMessage({ kind: 'permission_resolved', requestId, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));

      if (decision.allow) {
        if (decision.rememberEntry && typeof decision.rememberEntry === 'string') {
          if (!sdkOptions.allowedTools.includes(decision.rememberEntry)) {
            sdkOptions.allowedTools.push(decision.rememberEntry);
          }
          if (Array.isArray(sdkOptions.disallowedTools)) {
            sdkOptions.disallowedTools = sdkOptions.disallowedTools.filter(entry => entry !== decision.rememberEntry);
          }
        }
        return { behavior: 'allow', updatedInput: (decision.updatedInput ?? input) as Record<string, unknown> };
      }

      return { behavior: 'deny', message: decision.message ?? 'User denied tool use' };
    };

    // The SDK's own `query`, unless the caller supplies one (tests script the
    // stream to drive the hold logic below without a CLI process). The
    // scripted handles declare only the methods the shared context type
    // promises, so the cast is where they meet this runtime's fuller
    // ClaudeQuery expectation.
    const createQuery: (input: { prompt: AsyncIterable<SDKUserMessage>; options: ClaudeSdkOptions }) => ClaudeQuery =
      context.createQuery
        ? (input) => context.createQuery!(input) as ClaudeQuery
        : query;
    if (options.onBeforeInputAccepted?.() === false) {
      throw new AppError('Queued input changed before submission.', { code: 'PROVIDER_INPUT_DEFERRED', statusCode: 409 });
    }
    // Writes one more message to the held stdin stream (steering). Replaced
    // once the stream exists; refuses until then and after the release.
    let pushPromptMessage: (message: SDKUserMessage | (SDKUserMessage & { priority?: string })) => boolean = () => false;
    // Every message steered into this run, by the uuid it was sent with. The CLI
    // echoes a message written to its stdin when it reads it, and only these
    // echoes are shown — the turn's own prompt is already on screen.
    const steeredMessageIds = new Set<string>();
    // The steered messages the CLI has not read yet. While any remain, the
    // turn's `result` does not end the run: the CLI reads them in a follow-up
    // turn of its own.
    const pendingSteerIds = new Set<string>();
    let steerFollowUpTimer: ReturnType<typeof setTimeout> | null = null;
    // Runs the current turn's completion (complete frame, notifications). Set
    // by the `result` branch, so the steer grace timer can end the run with
    // exactly what that result would have done.
    let settleTurnResult: () => void = () => {};

    // Delivers a user message into this run while its turn is going. Priority
    // `next` makes the CLI read it at the next tool-call boundary, without
    // stopping the turn; a turn that ends before one runs it as a follow-up
    // turn instead.
    const steerIntoTurn: SteerInput = async ({ command: steerCommand, images, files, messageId }) => {
      if (turnCompleteSent) {
        return false;
      }
      const [steerMessage] = await buildPromptMessages(steerCommand, images, files, options.cwd);
      // Reading attachments takes a moment; the turn may have ended meanwhile.
      if (turnCompleteSent || !steerMessage) {
        return false;
      }
      pendingSteerIds.add(messageId);
      steeredMessageIds.add(messageId);
      const pushed = pushPromptMessage({ ...steerMessage, priority: 'next', uuid: messageId } as SDKUserMessage);
      if (!pushed) {
        pendingSteerIds.delete(messageId);
        steeredMessageIds.delete(messageId);
      }
      return pushed;
    };

    // Makes the CLI echo each message it reads from stdin, at the moment it
    // reads it. For a steered message that echo is the only word on when — and
    // whether — Claude actually took it in; the run loop below drops every
    // other echo, so nothing else changes on screen.
    sdkOptions.extraArgs = { ...(sdkOptions.extraArgs || {}), 'replay-user-messages': null };

    let heldPrompt = createHeldPromptStream(promptMessages, options.onInputAccepted);
    pushPromptMessage = heldPrompt.push;
    const releasePromptStreamNow = () => {
      leaveResidentIdle();
      inputReleased = true;
      const registeredKey = sessionKey();
      const registered = registeredKey ? getSession(registeredKey) : undefined;
      if (registered && registered.instance === queryInstance) {
        registered.inputReleased = true;
      }
      // Any release ends the run; a pending steer grace timer has nothing left
      // to wait for and must not fire `settleTurnResult` after the run is gone.
      if (steerFollowUpTimer) {
        clearTimeout(steerFollowUpTimer);
        steerFollowUpTimer = null;
      }
      heldPrompt.release();
    };
    // A release while a native side question is still outstanding would close
    // stdin under it and silently drop the question, so it is deferred onto
    // the session entry instead. The idle ceiling's own call forces the
    // release through (`isIdleCeiling`), so a question the CLI never answers
    // cannot hold the process forever.
    releasePromptStream = (isIdleCeiling = false) => {
      const key = sessionKey();
      const found = key ? getSession(key) : undefined;
      const entry = found && found.instance === queryInstance ? found : null;
      if (entry && (entry.pendingNativeSideQuestions ?? 0) > 0 && !isIdleCeiling) {
        entry.releaseDeferred = true;
        // Re-arm the same idle ceiling that governs every other hold, so an
        // unanswered question is rechecked instead of waiting on this ask
        // alone.
        scheduleRelease();
        return;
      }
      if (entry) {
        entry.releaseDeferred = false;
      }
      releasePromptStreamNow();
    };
    try {
      queryInstance = createQuery({
        prompt: heldPrompt.stream,
        options: sdkOptions
      });
    } catch (hookError) {
      // Older/newer SDK versions may not accept hook shapes yet.
      // Keep notification behavior operational via runtime events even if hook registration fails.
      console.warn('Failed to initialize Claude query with hooks, retrying without hooks:', (hookError as { message?: string })?.message || hookError);
      delete sdkOptions.hooks;
      // Discard the abandoned stream and build a fresh one for the retry.
      heldPrompt.release();
      heldPrompt = createHeldPromptStream(promptMessages, options.onInputAccepted);
      pushPromptMessage = heldPrompt.push;
      queryInstance = createQuery({
        prompt: heldPrompt.stream,
        options: sdkOptions
      });
    }

    // The CLI titles a session (its `ai-title`) only from the first prompt of
    // the process that created it, and skips a slash command. Every turn here
    // after the first resumes in a new process, which never tries again, so a
    // session opened with `/skill ...` or whose one attempt failed stays
    // untitled for good. Each turn therefore asks the engine itself: it
    // answers with the title it already has (custom or ai) without a model
    // call, declines a slash command, and otherwise writes a fresh `ai-title`
    // that the session synchronizer picks up. Once it reports a title, this
    // process stops asking; one request at a time. A slash command is named
    // from its arguments (see `sessionTitleSource`).
    let sessionTitleKnown = false;
    let sessionTitleRequested = false;
    let slashCommands = new Set<string>();
    const requestSessionTitle = () => {
      if (sessionTitleKnown || sessionTitleRequested || options.botSystemPrompt) return;
      if (!queryInstance || typeof queryInstance.generateSessionTitle !== 'function') return;
      const description = sessionTitleSource(command, slashCommands);
      if (!description) return;
      const reportFailure = (error: unknown) => {
        // A process that exits before the title arrives drops the request;
        // the next turn asks again.
        console.warn('[Claude SDK] Session title request failed:', (error as { message?: string })?.message || error);
      };
      sessionTitleRequested = true;
      try {
        const titleRequest = queryInstance.generateSessionTitle(description, { persist: true });
        Promise.resolve(titleRequest).then((title) => {
          if (title) sessionTitleKnown = true;
        }, reportFailure).finally(() => { sessionTitleRequested = false; });
      } catch (error) {
        // The method is not declared in the SDK's types; never let it break the turn.
        sessionTitleRequested = false;
        reportFailure(error);
      }
    };

    const isTurnInFlight = () => !turnCompleteSent;

    // A turn the process cannot take after all goes to a fresh process,
    // which supersedes this one as any new run does.
    const moveTurnToFreshProcess = (next: PendingHeldTurn) => {
      next.resolve(queryClaudeSDK(next.command, { ...next.options, skipHeldProcess: true }, next.writer, context));
    };
    // The process can no longer take a turn: it is going away, so the run's
    // wind-down (`finally`) moves whatever is still pending.
    const processGoingAway = () => inputReleased || supersededInstances.has(queryInstance)
      || (abortedInstances.has(queryInstance) && !turnOnlyAbortTokens.has(queryInstance));

    // The turn ended with nothing outstanding. Keep the process for the
    // session's next turn unless residency is off, the turn's prompt is about
    // to be re-sent on a fresh process (`pendingIdleResend`), or the process is
    // already going. The caller is released here: it waits for nothing more.
    // Only a caller that sends the session's later turns through here asks
    // for it (`residentBetweenTurns`, the chat gateway); a one-shot caller's
    // process would wait for a turn that never comes.
    const enterResidentIdle = () => {
      if (residentIdle) return;
      const idleMs = residentIdleMs();
      const key = sessionKey();
      if (!options.residentBetweenTurns || idleMs <= 0 || residentMax() <= 0 || pendingIdleResend
        || processGoingAway() || !key || getSession(key)?.instance !== queryInstance) {
        releasePromptStream();
        return;
      }
      residentIdle = true;
      idleTranscriptOffset = null;
      const transcriptPath = key ? context.resolveTranscriptPath?.(key) : undefined;
      if (transcriptPath) {
        // Read now, synchronously: a line another process appends a moment
        // later must land after the recorded length.
        try {
          idleTranscriptOffset = statSync(transcriptPath).size;
        } catch {
          // No transcript yet: nothing to compare against.
        }
      }
      residentIdleTimer = setTimeout(() => {
        residentIdleTimer = null;
        releasePromptStream();
      }, idleMs);
      residentIdleTimer.unref?.();
      registerIdleResident(key, queryInstance, () => releasePromptStream());
      sessionHistoryCache.invalidate(key);
      onResidentIdle();
    };
    // Whether another process continued the conversation while this one was
    // idle; it then holds a stale conversation and must not take the turn.
    const writtenByAnotherWhileIdle = async () => {
      const key = sessionKey();
      const transcriptPath = key ? context.resolveTranscriptPath?.(key) : undefined;
      if (!residentIdle || !transcriptPath || idleTranscriptOffset === null) return false;
      return transcriptWrittenByAnother(transcriptPath, idleTranscriptOffset, ownEntryUuids);
    };

    // Effective context window measured from `getContextUsage({ detail: 'summary' })`.
    // Claude Code distinguishes the model's hard limit (`result.modelUsage`, e.g. 1M)
    // from the active autocompact policy window (`rawMaxTokens`, e.g. 400k under
    // `tengu_glimmering_blanket`, or whatever `CLAUDE_CODE_AUTO_COMPACT_WINDOW` sets).
    // Once `getContextUsage()` answers, it is authoritative for this model so the
    // composer reflects the real compaction ceiling and `result.modelUsage` does not
    // overwrite it; `result.modelUsage` stays the fallback when the probe is unavailable.
    let measuredContextWindow: number | null = null;
    let contextWindowGeneration = 0;

    const applyObservedContextWindow = (windowSize: number, sessionIdHint?: string | null) => {
      const changed = windowSize !== reportedContextWindow;
      reportedContextWindow = windowSize;
      const memoryKey = sessionIdHint || capturedSessionId || providerSessionId || '';
      if (memoryKey) {
        rememberClaudeContextWindow(memoryKey, windowSize);
      }
      const cacheKey = sessionKey();
      if (changed && cacheKey) {
        // A history page cached before this update carries the old total.
        sessionHistoryCache.invalidate(cacheKey);
      }
    };

    const publishContextWindowCorrection = (windowSize: number) => {
      if (streamLoopEnded || supersededInstances.has(queryInstance)) return;
      const current = getSession(sessionKey());
      if (!current && abortedInstances.has(queryInstance)) return;
      if (lastSentTokenBudget && lastSentTokenBudget.total !== windowSize) {
        lastSentTokenBudget = { ...lastSentTokenBudget, total: windowSize };
        ws.send(createNormalizedMessage({
          kind: 'status',
          text: 'token_budget',
          tokenBudget: lastSentTokenBudget,
          sessionId: capturedSessionId || sessionId || null,
          provider: 'claude',
        }));
      }
    };

    const createProcessContextWindowProbe = () => {
      const generation = contextWindowGeneration;
      return createBoundedContextWindowProbe(
        async () => {
          const query = queryInstance as unknown as {
            getContextUsage?: (options: { detail: 'summary' }) => Promise<unknown>;
          };
          if (typeof query.getContextUsage !== 'function') return null;
          const usage = await query.getContextUsage({ detail: 'summary' }) as Record<string, unknown> | null;
          const total = Number(usage?.rawMaxTokens) || Number(usage?.maxTokens);
          return Number.isFinite(total) && total > 0 ? total : null;
        },
        (windowSize) => {
          if (generation !== contextWindowGeneration) return;
          measuredContextWindow = windowSize;
          applyObservedContextWindow(windowSize);
          publishContextWindowCorrection(windowSize);
        },
      );
    };
    let probeContextWindow = createProcessContextWindowProbe();
    const resetContextWindowProbe = () => {
      contextWindowGeneration += 1;
      measuredContextWindow = null;
      reportedContextWindow = null;
      probeContextWindow = createProcessContextWindowProbe();
    };

    // Applies a continued turn's model, permission mode and effort to the
    // live process. Measured: each takes effect from the next turn's request.
    const switchProcessFor = async (next: PendingHeldTurn) => {
      if (!queryInstance) return;
      if (next.sdkOptions.model !== sdkOptions.model) {
        await queryInstance.setModel(next.sdkOptions.model);
        sdkOptions.model = next.sdkOptions.model;
        resetContextWindowProbe();
      }
      const nextMode = next.sdkOptions.permissionMode ?? 'default';
      if (nextMode !== (sdkOptions.permissionMode ?? 'default')) {
        await queryInstance.setPermissionMode(nextMode);
        sdkOptions.permissionMode = next.sdkOptions.permissionMode;
        // `canUseTool` reads this list; plan mode's tools come and go with it.
        const planTools = new Set(PLAN_MODE_TOOLS.filter((tool) => !next.baseAllowedTools.includes(tool)));
        const kept = sdkOptions.allowedTools.filter((tool) => !planTools.has(tool));
        sdkOptions.allowedTools = nextMode === 'plan' ? [...kept, ...planTools] : kept;
      }
      const nextEffort = next.sdkOptions.effort;
      if (nextEffort !== undefined && nextEffort !== currentEffort) {
        await queryInstance.applyFlagSettings({ effortLevel: nextEffort });
        currentEffort = nextEffort;
      } else if (nextEffort === undefined && next.modelTakesEffort && currentEffort !== undefined) {
        // Back to the CLI's default; reachable only when the process started
        // without `--effort`, which `continueTurn` checks.
        await queryInstance.applyFlagSettings({ effortLevel: null });
        currentEffort = undefined;
      }
    };

    // Starts the turn handed over by `continueTurn`: switches the process to
    // the turn's settings, rebinds the per-turn state to the new turn's
    // writer, and writes its messages into stdin. The turn stays in
    // `pendingTurn` until it is written, so a stop can withdraw it and the
    // run's wind-down can move it while the switches are awaited.
    const startPendingTurn = async () => {
      const next = pendingTurn;
      if (!next || next.starting) return;
      next.starting = true;
      try {
        let switchTimer: NodeJS.Timeout | undefined;
        await Promise.race([
          switchProcessFor(next),
          new Promise((_resolve, reject) => {
            switchTimer = setTimeout(() => reject(new Error('switch timed out')), HELD_PROCESS_SWITCH_TIMEOUT_MS);
            switchTimer.unref?.();
          }),
        ]).finally(() => clearTimeout(switchTimer));
      } catch (error) {
        if (pendingTurn !== next) return;
        pendingTurn = null;
        console.warn('[Claude SDK] Held process could not switch to the next turn\'s settings:', (error as { message?: string })?.message || error);
        moveTurnToFreshProcess(next);
        return;
      }
      // Withdrawn by a stop, or already moved by the wind-down.
      if (pendingTurn !== next || processGoingAway()) return;
      pendingTurn = null;
      if (next.options.onBeforeInputAccepted?.() === false) {
        next.resolve(Promise.reject(new AppError('Queued input changed before submission.', {
          code: 'PROVIDER_INPUT_DEFERRED', statusCode: 409,
        })));
        return;
      }
      idleBeforeHandover = false;
      leaveResidentIdle();
      // Drop any buffered partial text from the previous turn before rebinding `ws`.
      textStreamer.stop();
      // Only the lines written from here on are compared against another writer.
      ownEntryUuids.clear();

      ws = next.writer;
      command = next.command;
      options = next.options;
      sessionSummary = next.options.sessionSummary;
      turnCompleteSent = false;
      assistantBudgetSent = false;
      lastSentTokenBudget = null;
      turnSawTaskNotification = false;
      turnAssistantText = '';
      turnToolUseCount = 0;
      pendingIdleResend = false;
      heldForBackgroundWork = false;
      turnSawInputEcho = false;
      turnPersistedReported = false;
      turnBaselineTranscriptOffset = readClaudeTranscriptByteLength(
        resolveCandidateClaudeTranscriptPath(context, sessionId, capturedSessionId, options.cwd || options.projectPath),
      );
      if (idleReleaseTimer) {
        clearTimeout(idleReleaseTimer);
        idleReleaseTimer = null;
      }
      turnResolvers.push(next.resolve);
      const key = sessionKey();
      const session = getSession(key);
      if (session?.instance === queryInstance) session.writer = ws;
      if (capturedSessionId && typeof ws.setSessionId === 'function') ws.setSessionId(capturedSessionId);
      // The new turn's writer starts from the strip as it stands.
      broadcastBackgroundTasks();
      heldPrompt.push(next.promptMessages, next.options.onInputAccepted);
    };
    const runPendingTurn = () => {
      startPendingTurn().catch((error) => {
        // Never an unhandled rejection: report on whichever writer the turn
        // reached, and end every turn still owed an answer.
        console.error('[Claude SDK] Failed to hand a turn to the held process:', error);
        const next = pendingTurn;
        pendingTurn = null;
        if (next) moveTurnToFreshProcess(next);
        resolveTurns();
      });
    };

    // Takes a later turn of this session while the process is held for its
    // background work. Null when it cannot: a reply is still running, stdin
    // is closed, the run was stopped or superseded, another turn is already
    // waiting, or the turn needs a process started differently (directory,
    // tool permissions, MCP, ultracode; leaving plan mode a process started
    // in; turning on bypass permissions; back to the default effort from a process started with `--effort`,
    // which `effortLevel: null` would not undo). A turn arriving while the
    // CLI is inside a turn — relaying a finished task, or ending the reply
    // the user just stopped — waits for that turn's `result`, so it is never
    // folded into it.
    const continueTurn = (next: HeldTurnRequest): Promise<void> | null => {
      const awaitingStoppedResult = turnOnlyAbortTokens.has(queryInstance);
      const refusal = (!turnCompleteSent && !awaitingStoppedResult) ? 'reply in flight'
        : pendingTurn ? 'another turn pending'
          : processGoingAway() ? 'process going away'
            : next.compatibilityKey !== compatibilityKey ? 'start options differ'
              // Measured: a process does not see a CLAUDE.md written after it started.
              : (residentIdle && next.configFingerprint !== configFingerprint) ? 'config changed'
                : (startedInPlan && next.sdkOptions.permissionMode !== 'plan') ? 'left plan mode'
                  // Measured: the CLI refuses bypass unless launched with it.
                  : (!startedWithBypass && next.sdkOptions.permissionMode === 'bypassPermissions') ? 'bypass not launched'
                    // Fail-closed: never reuse a bypass-launched process when a turn downgrades permissions (e.g. IM clamped turn).
                    : (startedWithBypass && next.sdkOptions.permissionMode !== 'bypassPermissions') ? 'left bypass mode'
                      : (startedWithEffort && next.sdkOptions.effort === undefined && next.modelTakesEffort) ? 'effort reset'
                        : null;
      if (refusal) {
        // With background work outstanding a refusal surfaces as a deferred
        // send the user cannot act on, so the reason must be in the log.
        if (backgroundWork.hasPending(sessionKey())) {
          console.warn(`[Claude SDK] Held process refused the next turn of ${sessionKey()}: ${refusal}`);
        }
        return null;
      }
      return new Promise<void>((resolve) => {
        pendingTurn = { ...next, resolve };
        // Out of the idle timer and the eviction order while the turn goes in.
        idleBeforeHandover = residentIdle;
        leaveResidentIdle();
        if (!cliTurnActive && !awaitingStoppedResult) runPendingTurn();
      });
    };
    // A stop that arrives while a handed-over turn still waits to be written
    // withdraws just that turn.
    const withdrawPendingTurn = (): boolean => {
      const next = pendingTurn;
      if (!next) return false;
      pendingTurn = null;
      next.resolve();
      if (idleBeforeHandover) {
        idleBeforeHandover = false;
        enterResidentIdle();
      }
      return true;
    };
    const isResidentIdle = (): boolean => residentIdle;
    // Work that must not be reclaimed: a reply in flight, background work or
    // the reply it owes, or a turn handed over and not yet written.
    const hasWork = (): boolean => {
      const key = sessionKey();
      return !turnCompleteSent || cliTurnActive || Boolean(pendingTurn) || pendingIdleResend
        || backgroundReplyPending || Boolean(key && backgroundWork.hasPending(key));
    };
    const turnHooks: ClaudeTurnHooks = {
      isTurnInFlight, steerInput: steerIntoTurn, continueTurn, withdrawPendingTurn, isResidentIdle, hasWork, writtenByAnotherWhileIdle,
      // A full stop closes stdin and then aborts this controller. The SDK
      // force-kills the CLI after its short grace window, instead of letting
      // it wind down for minutes while background work keeps reporting.
      abortProcess: () => abortController.abort(),
    };
    // Track the query instance for abort capability
    const mapKey = sessionKey();
    if (mapKey) {
      addSession(mapKey, queryInstance, ws, releasePromptStream, turnHooks);
    }
    // The new owner clears stale cards even if its turn starts no background work.
    broadcastBackgroundTasks();

    // Process streaming messages
    console.log('Starting async generator loop for session:', capturedSessionId || 'NEW');
    for await (const rawMessage of queryInstance) {
      const message = rawMessage as ClaudeStreamMessage;
      subagentOrigins.observe(message);
      // Late output from an interrupted run must never mutate the new run's
      // task state or clear its cards on the shared session stream.
      const loopKey = sessionKey();
      const current = getSession(loopKey);
      if (current && current.instance !== queryInstance) supersededInstances.add(queryInstance);
      if (supersededInstances.has(queryInstance)
        || (!current && abortedInstances.has(queryInstance))) break;
      if (typeof message.uuid === 'string') ownEntryUuids.add(message.uuid);
      if (message.type === 'system' && message.subtype === 'init') {
        cliTurnActive = true;
        leaveResidentIdle();
        if (Array.isArray(message.slash_commands)) slashCommands = new Set(message.slash_commands);
        requestSessionTitle();
        void probeContextWindow();
      }
      // Capture the provider session id from the stream.
      //
      // A first-prompt edit runs with `resumeFromScratch`, so the SDK starts a
      // brand-new session instead of resuming. The id in the stream is then a
      // *replacement* for the one the session row still holds: Claude writes a
      // new transcript, and the app row has to move with it (the gateway
      // repoints the row from the replacement descriptor). Without this the
      // run kept labelling its events with the old id and the new transcript
      // was indexed as an unrelated sidebar session.
      const replacesProviderSession = Boolean(
        options.resumeFromScratch && providerSessionId && capturedSessionId === providerSessionId,
      );
      if (message.session_id && (!capturedSessionId || replacesProviderSession)) {
        const previousSessionId = capturedSessionId;
        capturedSessionId = message.session_id;
        const capturedKey = sessionKey();
        if (capturedKey) {
          addSession(capturedKey, queryInstance, ws, releasePromptStream, turnHooks);
        }
        if (measuredContextWindow !== null) {
          rememberClaudeContextWindow(capturedSessionId, measuredContextWindow);
        }

        const replacement =
          previousSessionId && previousSessionId !== capturedSessionId
            ? { transcriptPath: replacementTranscriptPath(context, sessionId, capturedSessionId) }
            : undefined;

        // Set session ID on writer
        if (ws.setSessionId && typeof ws.setSessionId === 'function') {
          ws.setSessionId(capturedSessionId, replacement);
        }
        if (replacement) {
          console.log(
            `[Claude SDK] Session ${sessionId || '(none)'} moved from ${previousSessionId} to ${capturedSessionId} for the edited first prompt`,
          );
        }

        // Send session-created event only once for sessions with nothing to resume
        if (!providerSessionId && !sessionCreatedSent) {
          sessionCreatedSent = true;
          ws.send(createNormalizedMessage({ kind: 'session_created', newSessionId: capturedSessionId, sessionId: capturedSessionId, provider: 'claude' }));
        }
      } else {
        // session_id already captured
      }

      // The follow-up turn for unread steered messages has started; its own
      // `result` ends the run.
      if (steerFollowUpTimer && message.type === 'system' && message.subtype === 'init') {
        clearTimeout(steerFollowUpTimer);
        steerFollowUpTimer = null;
      }

      // The CLI's echo of a message it read from stdin (see `extraArgs`). A
      // steered message's echo is the only word on when Claude took it in —
      // show it like any user row, under the id it was sent with. Every other
      // echo (the turn's own prompt) is already on screen and must not come
      // twice, so it stops here.
      if (message.type === 'user' && (message as ClaudeStreamMessage).isReplay === true) {
        const echoedId = typeof message.uuid === 'string' ? message.uuid : '';
        pendingSteerIds.delete(echoedId);
        if (steeredMessageIds.has(echoedId)) {
          if (steerFollowUpTimer && pendingSteerIds.size === 0) {
            clearTimeout(steerFollowUpTimer);
            steerFollowUpTimer = null;
          }
          // Shown now, where Claude read it, on every tab watching the run.
          for (const steered of context.normalizeMessage(transformMessage(message), capturedSessionId || sessionId || null)) {
            // A message read mid-turn is stored as an attachment of the turn,
            // not a user row of its own, so it is no anchor for editing.
            delete steered.transcriptAnchorId;
            ws.send(steered);
          }
        } else {
          turnSawInputEcho = true;
        }
        continue;
      }

      // Text as it is being written. Subagent text stays inside its finished card.
      if (message.type === 'stream_event') {
        if (!message.parent_tool_use_id) {
          textStreamer.read(message.event as unknown as Record<string, unknown>);
        }
        continue;
      }

      // Transform and normalize message via adapter
      const transformedMessage = transformMessage(message);
      const sid = capturedSessionId || sessionId || null;

      // Use adapter to normalize SDK events into NormalizedMessage[]
      const normalized = context.normalizeMessage(transformedMessage, sid);
      for (const msg of normalized) {
        // Preserve parentToolUseId from SDK wrapper for subagent tool grouping
        if (transformedMessage.parentToolUseId && !msg.parentToolUseId) {
          msg.parentToolUseId = transformedMessage.parentToolUseId;
        }
        if (isSubagentPromptEcho(msg)) {
          continue;
        }
        if (msg.kind === 'text' && msg.role === 'assistant' && !msg.parentToolUseId && textStreamer.finishText()) {
          msg.replacesStreamedText = true;
        }
        ws.send(msg);
      }

      if (
        message.type === 'assistant'
        && !message.parent_tool_use_id
        && typeof message.message?.model === 'string'
        && message.message.model !== '<synthetic>'
      ) {
        mainThreadModel = message.message.model;
      }

      // Fallback when `getContextUsage()` is unavailable or failed: read the
      // model's hard window from the turn's `result.modelUsage`. Once
      // `getContextUsage()` has measured the effective window, keep it so
      // `result.modelUsage` does not overwrite an active autocompact window.
      const turnContextWindow = measuredContextWindow === null
        ? readReportedContextWindow(message, mainThreadModel)
        : null;
      if (turnContextWindow) {
        applyObservedContextWindow(turnContextWindow, message.session_id);
      }

      // Extract and send token budget updates from assistant usage payloads,
      // falling back to the turn's cumulative bill only for SDK builds that
      // report no per-assistant usage at all.
      let tokenBudgetData = extractTokenBudget(message, reportedContextWindow, mainThreadModel)
        || (assistantBudgetSent ? null : extractCumulativeTokenBudget(message, reportedContextWindow, mainThreadModel));
      // Read through a cast: the assignment sits later in this loop body.
      const previousBudget = lastSentTokenBudget as TokenBudget | null;
      if (
        !tokenBudgetData
        && turnContextWindow
        && previousBudget
        && previousBudget.total !== turnContextWindow
      ) {
        // The reading stands; only the window it is measured against was wrong.
        tokenBudgetData = { ...previousBudget, total: turnContextWindow };
      }
      if (tokenBudgetData) {
        if (message.type === 'assistant') {
          assistantBudgetSent = true;
          void probeContextWindow();
        }
        lastSentTokenBudget = tokenBudgetData;
        ws.send(createNormalizedMessage({ kind: 'status', text: 'token_budget', tokenBudget: tokenBudgetData, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
      }

      if (isTaskNotificationUserMessage(message)) {
        turnSawTaskNotification = true;
      }

      // Main-thread assistant blocks only: subagent traffic (parent_tool_use_id
      // set) is reported through the main thread's own tool calls, which are
      // counted there.
      if (message.type === 'assistant' && !message.parent_tool_use_id) {
        turnSawInputEcho = true;
        const content = message.message?.content;
        if (Array.isArray(content)) {
          for (const block of content) {
            if (block?.type === 'text') {
              turnAssistantText += (turnAssistantText ? '\n' : '') + (block.text || '');
            } else if (block?.type === 'tool_use') {
              turnToolUseCount += 1;
            }
          }
        }
      }

      // Nested and untracked tasks report elsewhere, so only main-thread work
      // waits for a reply; the check must precede `apply`, which drops the record.
      const expectsBackgroundReply = backgroundWork.settlesMainThreadWork(loopKey, message);
      const taskCardsChanged = backgroundWork.apply(loopKey, message);
      const wakeupsExpired = backgroundWork.expireWakeups(loopKey);
      if (wakeupsExpired || expectsBackgroundReply) backgroundReplyPending = true;
      if (taskCardsChanged || wakeupsExpired || expectsBackgroundReply) broadcastBackgroundTasks();
      scheduleWakeupCardExpiry();

      // A task the user stopped or the app killed gets no follow-up turn from
      // the CLI — only its `stopped` notification or `killed` patch — so when
      // that was the last outstanding task
      // nothing will ever push the `result` the release below waits for, and
      // the process would sit until the idle ceiling. Release it here. A
      // task that completed or failed is different: the CLI relays its result
      // in a turn of its own, which closing stdin now would cut short.
      if (
        heldForBackgroundWork
        && endsTaskWithoutReply(message)
        && !backgroundWork.hasPending(loopKey)
        && !backgroundReplyPending
        && !pendingTurn
      ) {
        heldForBackgroundWork = false;
        if (idleReleaseTimer) {
          clearTimeout(idleReleaseTimer);
          idleReleaseTimer = null;
        }
        enterResidentIdle();
      }

      if (message.type === 'result') {
        textStreamer.stop();
        cliTurnActive = false;
        turnSawInputEcho = true;
        await reportTurnInputPersisted();
        // The turn the user stopped ends here. The abort already told the
        // client it was over, so from now on this run is in its post-turn
        // hold like any other, and later results are background replies.
        if (turnOnlyAbortTokens.delete(queryInstance)) {
          abortedInstances.delete(queryInstance);
          turnCompleteSent = true;
          resolveTurns();
          if (options.suppressNotifications !== true) {
            notifyRunStopped({
              userId: ws?.userId || null,
              provider: 'claude',
              sessionId: sessionId || capturedSessionId || null,
              sessionName: sessionSummary,
              stopReason: 'aborted'
            });
          }
        }
        backgroundReplyPending = false;
        const workLapsed = backgroundWork.endTurn(loopKey);
        if (workLapsed || (lastBroadcastPending && !backgroundWork.hasPending(loopKey))) broadcastBackgroundTasks();
        // The turn is done as far as the client is concerned.
        const abortPending = loopKey ? abortedInstances.has(queryInstance) : false;
        const stillOutstanding = backgroundWork.hasPending(loopKey);
        // Runs the current turn's completion. Extracted so the steer grace
        // timer can end the run with exactly what this result would have done.
        const settleTurnResult = () => {
          // An error result ends the turn as a failure even though the CLI
          // exits cleanly: the error text already streamed as the reply, and
          // only the exit code tells orchestration callers the turn produced
          // no real work (an auth failure used to settle as a successful task).
          const resultFailed = message.subtype !== 'success' || message.is_error === true;
          pendingIdleResend = !resultFailed && shouldResendPromptForIdleTurn({
            hasPrompt: typeof command === 'string' && command.trim().length > 0,
            sawTaskNotification: turnSawTaskNotification,
            assistantText: turnAssistantText,
            toolUseCount: turnToolUseCount
          });
          turnCompleteSent = true;
          ws.send(createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: resultFailed ? 1 : 0 }));
          resolveTurns();
          if (!pendingIdleResend && options.suppressNotifications !== true) {
            notifyRunStopped({
              userId: ws?.userId || null,
              provider: 'claude',
              sessionId: sessionId || capturedSessionId || null,
              sessionName: sessionSummary,
              stopReason: 'completed'
            });
          }
        };
        if (!turnCompleteSent && !abortPending) {
          if (pendingSteerIds.size > 0) {
            // The turn ended before Claude reached a tool-call boundary, so the
            // steered messages it never read are still queued in the CLI, which
            // runs them as a follow-up turn on this same process. The run is not
            // over for the client yet, and stdin must stay open for that turn.
            if (steerFollowUpTimer) {
              clearTimeout(steerFollowUpTimer);
            }
            steerFollowUpTimer = setTimeout(() => {
              steerFollowUpTimer = null;
              console.warn(`[Claude SDK] Steered message(s) never started a follow-up turn for session ${loopKey}; ending the run.`);
              pendingSteerIds.clear();
              settleTurnResult();
            }, STEER_FOLLOW_UP_GRACE_MS);
            steerFollowUpTimer.unref?.();
          } else {
            settleTurnResult();
          }
        } else if (heldForBackgroundWork && !abortPending && !stillOutstanding) {
          // A result after the turn already reported complete means the work we
          // held the process open for has finished and pushed a follow-up turn
          // — the last of it, when nothing else is still running.
          notifyBackgroundWorkCompleted({
            userId: ws?.userId || null,
            provider: 'claude',
            sessionId: sessionId || capturedSessionId || null,
            sessionName: sessionSummary
          });
        }
        // Work started during this turn, or work from an earlier turn that
        // has not settled yet (a follow-up turn reports one task in while
        // another is still going), is still running. Hold the process open
        // so it can finish and report back in a follow-up turn; the ceiling
        // is only a backstop for work that never reports.
        //
        // The release when the last task settles is this same branch on the
        // follow-up turn the CLI pushes for it, not the settling event
        // itself: closing stdin at that moment would cut the turn that
        // relays the task's result.
        //
        // Task events settle only their own calls. A simultaneous pending
        // wakeup or monitor still needs the process even after an agent ends.
        if (stillOutstanding) {
          heldForBackgroundWork = true;
          scheduleRelease();
        } else if (pendingSteerIds.size > 0) {
          // The steered follow-up turn the CLI is about to run keeps stdin
          // open on its own; the steer grace timer above is the backstop.
          heldForBackgroundWork = false;
        } else if (!pendingTurn) {
          // Either nothing was backgrounded, or the background work just
          // reported in — the process waits for the next turn, idle.
          heldForBackgroundWork = false;
          if (idleReleaseTimer) {
            clearTimeout(idleReleaseTimer);
            idleReleaseTimer = null;
          }
          if (lastBroadcastHadTasks) {
            broadcastBackgroundTasks();
          }
          enterResidentIdle();
        }
        // A turn that waited for this turn to end goes in now.
        if (pendingTurn) runPendingTurn();
      } else if (idleReleaseTimer) {
        // Background activity after the turn — push the countdown back out.
        scheduleRelease();
      }
    }

    // Clean up session on completion — only while this run still owns the map
    // entry. A superseding run may have replaced it, and deleting here would
    // strand that run.
    const endKey = sessionKey();
    if (endKey && getSession(endKey)?.instance === queryInstance) {
      removeSession(endKey);
    }

    // A superseded run winds down silently: the map entry, the abort flag,
    // and all client-facing events belong to the run that replaced it.
    const superseded = supersededInstances.has(queryInstance);

    // Send the terminal completion event — skipped for aborted runs, whose
    // terminal `complete` (aborted: true) was already sent by abort-session, and
    // for runs that already reported completion when their `result` arrived.
    const wasAborted = !superseded && endKey ? abortedInstances.delete(queryInstance) : false;

    // The turn only acknowledged the injected task-notification and swallowed
    // the user's prompt. Re-run the prompt once on a fresh CLI process: the
    // notification now has its response recorded in the transcript, so the
    // resumed turn sees just the prompt and acts on it. Capped at one resend
    // so a CLI that keeps emitting placeholder turns cannot loop.
    if (pendingIdleResend && !superseded && !wasAborted && capturedSessionId && !options.idleResendAttempt) {
      console.log(`[Claude SDK] Session ${capturedSessionId} turn only acknowledged a task-notification; resending the prompt once`);
      return queryClaudeSDK(
        command,
        {
          ...options,
          providerSessionId: capturedSessionId,
          // The resend continues from the swallowed turn as-is; edit anchors
          // and scratch restarts belong to the original attempt only.
          resumeAnchorId: undefined,
          resumeFromScratch: undefined,
          idleResendAttempt: true
        },
        ws,
        context
      );
    }

    if (!turnCompleteSent && !superseded) {
      turnCompleteSent = true;
      if (!wasAborted) {
        ws.send(createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: 0 }));
      }
      if (options.suppressNotifications !== true) {
        notifyRunStopped({
          userId: ws?.userId || null,
          provider: 'claude',
          sessionId: sessionId || capturedSessionId || null,
          sessionName: sessionSummary,
          stopReason: wasAborted ? 'aborted' : 'completed'
        });
      }
    }
    // Complete

  } catch (error) {
    if (error instanceof AppError && error.code === 'PROVIDER_INPUT_DEFERRED') throw error;
    console.error('SDK query error:', error);

    // Clean up session on error — only while this run still owns the map entry
    // (a superseding run may have replaced it).
    const errorKey = sessionKey();
    if (errorKey && getSession(errorKey)?.instance === queryInstance) {
      removeSession(errorKey);
    }

    if (supersededInstances.has(queryInstance)) {
      // Interrupted because a newer run took over this session id; that run
      // owns the abort flag and all further client-facing events.
      return;
    }

    const wasAborted = errorKey ? abortedInstances.delete(queryInstance) : false;
    if (wasAborted) {
      // The abort already produced the terminal complete; a generator throw
      // caused by interrupt() is expected noise, not a user-facing error.
      return;
    }

    // An idle-resident process that dies (killed, out of memory) failed no
    // turn: the last one completed long ago, and the next starts afresh.
    if (residentIdle) {
      console.warn(`[Claude SDK] Idle process for session ${errorKey} exited:`, (error as { message?: string })?.message || error);
      return;
    }

    // Check if Claude CLI is installed for a clearer error message
    const installed = await context.isProviderInstalled();
    const errorContent = !installed
      ? 'Claude Code is not installed. Please install it first: https://docs.anthropic.com/en/docs/claude-code'
      : (error as { message?: string }).message;

    // Send error to WebSocket, then the terminal complete. A run that already
    // reported completion and then failed during its post-turn hold still
    // surfaces the error, but must not emit a second terminal complete.
    ws.send(createNormalizedMessage({ kind: 'error', content: errorContent, sessionId: capturedSessionId || sessionId || null, provider: 'claude' }));
    if (!turnCompleteSent) {
      ws.send(createCompleteMessage({ provider: 'claude', sessionId: capturedSessionId || sessionId || null, exitCode: 1 }));
    }
    if (options.suppressNotifications !== true) {
      notifyRunFailed({
        userId: ws?.userId || null,
        provider: 'claude',
        sessionId: sessionId || capturedSessionId || null,
        sessionName: sessionSummary,
        error
      });
    }
  } finally {
    textStreamer.stop();
    streamLoopEnded = true;
    await reportTurnInputPersisted();
    // Always close stdin — otherwise an aborted or failed run leaves the CLI
    // process (and its MCP servers) alive until the server exits.
    if (idleReleaseTimer) {
      clearTimeout(idleReleaseTimer);
      idleReleaseTimer = null;
    }
    if (wakeupCardTimer) clearTimeout(wakeupCardTimer);
    const finallyKey = sessionKey();
    if (!supersededInstances.has(queryInstance)
      && (!getSession(finallyKey) || getSession(finallyKey)?.instance === queryInstance)) {
      backgroundReplyPending = false;
      backgroundWork.clear(finallyKey);
      if (lastBroadcastHadTasks || lastBroadcastPending) broadcastBackgroundTasks();
    }
    releasePromptStream();
    cancelRunApprovals(runToken);
    // Continued turns end with the process. One still waiting to go in never
    // reached it, so it runs on a fresh process instead.
    resolveTurns();
    const leftoverTurn = pendingTurn as PendingHeldTurn | null;
    if (leftoverTurn) {
      pendingTurn = null;
      leftoverTurn.resolve(queryClaudeSDK(leftoverTurn.command, { ...leftoverTurn.options, skipHeldProcess: true }, leftoverTurn.writer, context));
    }
  }
}

/**
 * Hands a turn to the session's held process when it can take it (see
 * `continueTurn` in `queryClaudeSDK`). `turn` settles when that turn ends; it
 * is wrapped so awaiting this function does not wait the turn out. Null when
 * there is no such process or it cannot take this turn, and the caller starts
 * a fresh one.
 */
async function continueOnHeldProcess(
  command: string,
  options: ClaudeRunOptions,
  writer: ClaudeWriter,
  context: ProviderRuntimeContext,
  providerSessionId: string | null,
): Promise<{ turn: Promise<void> } | null> {
  const sessionId = options.sessionId;
  if (!sessionId || options.skipHeldProcess || options.resumeAnchorId || options.resumeFromScratch) {
    return null;
  }
  const held = getSession(sessionId);
  if (!held?.continueTurn) {
    return null;
  }
  let prepared: ClaudeTurnPreparation;
  try {
    prepared = await prepareTurnInputs(command, options, context, providerSessionId);
  } catch {
    // The fresh run surfaces the same failure to the client.
    return null;
  }
  // Another turn may have replaced the process while the inputs were read.
  if (getSession(sessionId) !== held) {
    return null;
  }
  // Another process (the terminal) continued the conversation while this one
  // was idle: it holds a stale conversation, so the turn resumes afresh.
  if (await held.writtenByAnotherWhileIdle?.()) {
    console.log(`[Claude SDK] Session ${sessionId} was continued elsewhere while idle; resuming it on a fresh process`);
    held.releaseInput?.();
    return null;
  }
  if (getSession(sessionId) !== held) {
    return null;
  }
  const turn = held.continueTurn({ command, options, writer, ...prepared });
  return turn ? { turn } : null;
}

/**
 * Aborts an active SDK session. Used by the stop route and the runtime object.
 */
export async function abortClaudeSDKSession(sessionId: string): Promise<boolean> {
  const session = getSession(sessionId);

  if (!session) {
    console.log(`Session ${sessionId} not found`);
    return false;
  }

  // A turn handed to the held process but not yet written into it (it waits
  // for the CLI's relay, or for a stopped reply, to end) is all there is to
  // stop: withdraw it and leave the process, that turn and its background
  // work alone. Checked first, so a stop aimed at it is never swallowed.
  if (session.withdrawPendingTurn?.()) {
    return true;
  }

  // The turn is already being stopped and only waits for its `result`; a
  // repeated press must not interrupt again or disturb that bookkeeping.
  if (turnOnlyAbortTokens.has(session.instance)) {
    return true;
  }

  try {
    console.log(`Aborting SDK session: ${sessionId}`);

    // A reply stopped while background work it launched is still running
    // stops only the turn, as Esc does in the CLI: interrupt() leaves a
    // background Bash running (the CLI itself stops background agents and
    // reports them `stopped`), and closing stdin is what would kill the rest. Stopping in the
    // background phase itself (no reply in flight) still ends everything.
    const turnOnly = Boolean(session.isTurnInFlight?.()) && backgroundWork.hasPending(sessionId);

    // Mark before interrupting so the run loop knows not to emit its own
    // terminal complete (the abort handler sends the aborted one).
    abortedInstances.add(session.instance);

    if (turnOnly) {
      const turnOnlyToken = Symbol('turn-only-abort');
      turnOnlyAbortTokens.set(session.instance, turnOnlyToken);
      await session.instance.interrupt();
      const { instance } = session;
      setTimeout(() => {
        if (turnOnlyAbortTokens.get(instance) !== turnOnlyToken) return;
        turnOnlyAbortTokens.delete(instance);
        console.warn(`[Claude SDK] Session ${sessionId} never ended its interrupted turn; releasing the process`);
        session.releaseInput?.();
      }, TURN_ONLY_ABORT_RESULT_WAIT_MS).unref?.();
      return true;
    }

    // A full stop gives the process up whatever interrupt() does. It is a
    // control request the CLI must answer, and a CLI stuck winding down
    // background work may answer late or reject it; neither may skip the
    // release and the abort below.
    try {
      await interruptWithin(session.instance, FULL_STOP_INTERRUPT_WAIT_MS);
    } catch (error) {
      console.warn(`[Claude SDK] Session ${sessionId} did not take the interrupt; ending the process anyway:`, error);
    } finally {
      // Release the held stdin stream; without this the CLI stays up for the
      // rest of the post-turn hold even though the user cancelled. Aborting
      // the query controller then force-kills it once the SDK's short grace
      // window passes, instead of leaving it to the CLI's multi-minute
      // background wind-down.
      session.releaseInput?.();
      session.abortProcess?.();
    }

    // Update session status
    session.status = 'aborted';

    // A newer run may have taken the session id while interrupt was pending.
    if (getSession(sessionId)?.instance === session.instance) {
      removeSession(sessionId);
    }

    return true;
  } catch (error) {
    console.error(`Error aborting session ${sessionId}:`, error);
    // The run keeps going; let it emit its own terminal complete.
    abortedInstances.delete(session.instance);
    turnOnlyAbortTokens.delete(session.instance);
    return false;
  }
}

/**
 * Sessions whose background tasks are still outstanding, with the tasks.
 *
 * A session stays here after its turn's `result` for as long as the process
 * is held open for the work — which is exactly the window in which nothing
 * else (the chat run registry marks the run completed at `result`) knows the
 * session is still busy. Used by the chat off-screen queue's activity snapshot.
 */
export function listClaudeSDKBackgroundWork(): SessionBackgroundWork[] {
  const entries = backgroundWork.list();
  const listed = new Set(entries.map((entry) => entry.sessionId));
  // Waiting wakeups and follow-up replies are busy sessions without a live
  // task stop handle. Keep them in the off-screen queue's activity snapshot.
  for (const [sessionId, session] of activeSessions) {
    if (!listed.has(sessionId) && (backgroundWork.hasPending(sessionId) || session.backgroundReplyPending)) {
      entries.push({ sessionId, tasks: [] });
    }
  }
  return entries;
}

/**
 * Stops one outstanding background task through the SDK, which then emits a
 * `task_notification` with status `stopped` — the same event that drops the
 * task from the tracker and settles its card. Used by the background-task stop
 * route. Returns false when no live process is tracking the task.
 */
export async function stopClaudeSDKTask(sessionId: string, taskId: string): Promise<boolean> {
  const session = getSession(sessionId);
  if (!session || !backgroundWork.has(sessionId, taskId)) {
    return false;
  }
  await session.instance.stopTask(taskId);
  return true;
}

/**
 * Checks if an SDK session is currently active. Used by the run registry.
 */
export function isClaudeSDKSessionActive(sessionId: string): boolean {
  const session = getSession(sessionId);
  return Boolean(session && session.status === 'active');
}

/**
 * When the run behind a session started, or null when no run is up.
 *
 * The history reader uses this to tell a background agent launched by the
 * live process (still able to report back) from one launched by an earlier
 * process that has since exited (never will): a launch row older than the
 * live run cannot belong to it. Used by the Claude sessions history reader.
 */
export function getClaudeSDKSessionStartTime(sessionId: string): number | null {
  const session = getSession(sessionId);
  // An idle-resident process has nothing outstanding: an agent that never
  // reported back can no longer report, so it reads as stopped.
  if (!session || session.status !== 'active' || session.isResidentIdle?.()) return null;
  return session.startTime;
}

/**
 * Lets every Claude process the server keeps go, idle-resident or held for
 * background work, so none outlives the host. The server entrypoint calls it
 * at shutdown.
 */
export function closeClaudeResidentSessions(): void {
  for (const session of activeSessions.values()) {
    session.releaseInput?.();
    session.abortProcess?.();
  }
}

/**
 * Gets all active SDK session IDs. Used by the run registry's diagnostics.
 */
export function getActiveClaudeSDKSessions(): string[] {
  return getAllSessions();
}

/**
 * Get pending tool approvals for a specific session. Used by the
 * `chat.subscribe` replay to re-raise open permission prompts.
 */
export function getPendingApprovalsForSession(sessionId: string): Array<{
  requestId: string;
  toolName: string;
  input: unknown;
  context: unknown;
  sessionId: string;
  receivedAt: Date;
}> {
  const pending = [];
  for (const [requestId, resolver] of pendingToolApprovals.entries()) {
    if (resolver._sessionId === sessionId) {
      pending.push({
        requestId,
        toolName: resolver._toolName || 'UnknownTool',
        input: resolver._input,
        context: resolver._context,
        sessionId,
        receivedAt: resolver._receivedAt || new Date(),
      });
    }
  }
  return pending;
}

/**
 * Reconnect a session's WebSocketWriter to a new raw WebSocket.
 * Called when client reconnects (e.g. page refresh) while SDK is still running.
 * Returns true if writer was successfully reconnected.
 */
export function reconnectSessionWriter(sessionId: string, newRawWs: unknown): boolean {
  const session = getSession(sessionId);
  if (!session?.writer?.updateWebSocket) return false;
  session.writer.updateWebSocket(newRawWs);
  console.log(`[RECONNECT] Writer swapped for session ${sessionId}`);
  return true;
}

/**
 * Gets currently active background tasks for a session. Used by the runtime
 * object's `backgroundTasks.list` and the session status surface.
 */
export function getBackgroundTasksForSession(sessionId: string): ActiveBackgroundTask[] {
  return getSession(sessionId) ? backgroundWork.activeTasks(sessionId) : [];
}

/**
 * The Claude runtime the provider registry drives: one turn runner, abort,
 * permissions, background work, admission and release.
 */
/**
 * Delivers a user message into a session's running turn ("steering"): Claude
 * reads it at its next tool-call boundary and carries on with it in mind, with
 * nothing stopped. Resolves false when the session has no live run or its turn
 * has already been reported complete — the message could only start a new turn
 * then, which is the caller's to send.
 */
export async function steerClaudeSDKSession(
  sessionId: string,
  command: string,
  options: { messageId: string; images?: unknown; files?: unknown },
): Promise<boolean> {
  const session = getSession(sessionId);
  if (!session?.steerInput) {
    return false;
  }
  return session.steerInput({ command, images: options.images, files: options.files, messageId: options.messageId });
}

/**
 * SDK 0.3.311 ships `Query.prototype.askSideQuestion` without it in the SDK's
 * own typings (checked in node_modules/@anthropic-ai/claude-agent-sdk) — hence
 * the local types below rather than an imported one.
 */
type NativeSideQuestionResult = {
  response: string;
  synthetic: boolean;
};

type NativeSideQuestionCapableInstance = {
  askSideQuestion: (
    question: string,
    options?: { signal?: AbortSignal },
  ) => Promise<NativeSideQuestionResult | null>;
};

/**
 * Asks a side question on the live query of `request.appSessionId`, when one
 * is up and ships the method, or on a read-only fork otherwise (upstream
 * #1673).
 *
 * Measured upstream 2026-10-27 (SDK 0.3.311, five calls each, alternating):
 * median response time, native vs the fork — mid-turn 1504 ms vs 7476 ms,
 * background 2141 ms vs 5016 ms. Native wins in both busy states, so the
 * path taken here does not depend on which one the process is in: any live
 * query with the method answers natively.
 *
 * The fork fallback reads the live background tasks off this runtime's own
 * tracker, keyed by the app session id, so the fork's prompt can say which
 * of the session's own tasks are still running.
 */
async function askSideQuestion(
  request: SideQuestionRequest,
  sink: SideQuestionSink,
  context?: ProviderRuntimeContext,
): Promise<SideQuestionOutcome> {
  const session = getSession(request.appSessionId);
  // The SDK does not type this method (see above), so the instance is read
  // through the local type rather than `ClaudeQuery`. Kept alongside the
  // original (`session.instance`, typed `ClaudeQuery`) so the `finally`
  // below can compare identity without comparing through this cast — the
  // cast's structural type and `ClaudeQuery` share no members TS can see,
  // so a `===` between two values of those two types reads as a mistake.
  const instance = session?.instance as NativeSideQuestionCapableInstance | undefined;

  // A session whose stdin was already released (turn ended with no
  // background work, or the idle ceiling) still has `instance` around, but
  // a write into its input stream is silently dropped rather than answered.
  // The fork path below spawns its own process instead, so it is the only
  // one that can still reach this session's transcript.
  // `session &&` (not just `instance &&`) narrows `session` itself for the
  // rest of this block, since `instance` was read off it through a cast TS
  // cannot trace back.
  if (session && instance && typeof instance.askSideQuestion === 'function' && !session.inputReleased) {
    // Counted on the session entry so the run's release defers while this is
    // above zero, instead of closing stdin under the question.
    session.pendingNativeSideQuestions = (session.pendingNativeSideQuestions || 0) + 1;
    try {
      const result = await instance.askSideQuestion(request.question, { signal: request.signal });
      const response = result?.response;
      if (typeof response === 'string' && response.length > 0) {
        sink.delta(response);
        return { status: 'done', answer: response };
      }
      return { status: 'error', error: 'Claude returned no answer.', answer: '' };
    } catch (error) {
      // `request.signal` is what `dismiss` aborts to end this ask at once —
      // a deliberate drop, never retried. A session whose stdin was
      // released while this ask was still outstanding (a new turn
      // superseding this one via releaseHeldSession, which lets the old
      // process go directly and does not consult the pending count above)
      // is the CLI cancelling the question for a reason that was not that
      // signal — most of all "Side question cancelled" — so it gets one
      // more try on the read-only fork instead of surfacing the CLI's own
      // error. A plain failure with the session still live is not retried.
      // `session` (not a fresh lookup) so a map entry replaced meanwhile by
      // a new turn's own registration does not hide this very query's
      // release, which is set on this same object.
      // Cast through `unknown`: the `if` above narrowed `session.inputReleased`
      // to the literal `false`, but that narrowing does not survive the
      // `await` above in reality — the release can flip it from other code
      // while this call is in flight — so TS's belief that this comparison
      // can never be true is the stale part, not the check.
      if (!request.signal?.aborted && (session.inputReleased as unknown) === true) {
        return askClaudeSideQuestion(request, sink, {
          createQuery: context?.createQuery,
          liveTasks: backgroundWork.activeTasks(request.appSessionId).map((task) => ({
            taskId: task.taskId ?? task.id,
            toolUseId: task.id,
            taskType: task.toolName,
            description: task.description ?? task.command ?? '',
            startedAt: task.startedAt,
          })),
        });
      }
      return { status: 'error', error: error instanceof Error ? error.message : String(error), answer: '' };
    } finally {
      // Re-fetched: a mid-run re-registration (addSession, once the provider
      // session id lands) carries this count onto a new entry object for the
      // same instance, so the one to decrement is whichever is current now —
      // but only when it is still the entry for the instance this question
      // was asked on. A turn that superseded this run while the question was
      // in flight replaced the map entry with the new run's own (a different
      // `instance`, a count that was never incremented for this question),
      // and must not be decremented or released on this question's account.
      const entry = getSession(request.appSessionId);
      // Compared through `unknown`, not through the cast above: `entry.instance`
      // is `ClaudeQuery` and `instance` is that cast's type, and the two share
      // no member TS can see, so a direct `===` between them reads as
      // unintentional even though both sides are (or were) the very same object.
      if (entry && (entry.instance as unknown) === (instance as unknown)) {
        entry.pendingNativeSideQuestions = Math.max(0, (entry.pendingNativeSideQuestions || 0) - 1);
        if (entry.pendingNativeSideQuestions === 0 && entry.releaseDeferred) {
          entry.releaseDeferred = false;
          entry.releaseInput?.();
        }
      }
    }
  }

  return askClaudeSideQuestion(request, sink, {
    createQuery: context?.createQuery,
    liveTasks: backgroundWork.activeTasks(request.appSessionId).map((task) => ({
      taskId: task.taskId ?? task.id,
      toolUseId: task.id,
      taskType: task.toolName,
      description: task.description ?? task.command ?? '',
      startedAt: task.startedAt,
    })),
  });
}

export const claudeRuntime = {
  /** Supports strictResume, residentBetweenTurns=false, hasSessionWork, releaseSession, and permission bridging. */
  supportsTaskExecution: true,
  /** Separate CLI subprocess per session supports model-invisible per-session HTTP MCP injection. */
  supportsCoordinator: true,
  supportsInputAcceptance: true,
  /**
   * Test seam: reads one entry out of the live session map without reaching
   * into the module. Production never calls this; the native-side-question
   * tests use it to drive the entry's release and to wait for registration.
   */
  __testSessionEntry: (sessionId: string) => getSession(sessionId),
  run: queryClaudeSDK,
  abort: abortClaudeSDKSession,
  steer: steerClaudeSDKSession,
  /**
   * Answers a side question on a read-only fork of the session's native
   * process (upstream #1673). The session's live background tasks are told
   * to the fork in the prompt, so it never mistakes their state.
   */
  askSideQuestion: (request: SideQuestionRequest, sink: SideQuestionSink, context?: ProviderRuntimeContext): Promise<SideQuestionOutcome> =>
    askSideQuestion(request, sink, context),
  permissions: {
    resolve: resolveToolApproval,
    listPending: getPendingApprovalsForSession,
  },
  backgroundTasks: {
    list: getBackgroundTasksForSession,
    isPending: (sessionId: string) => {
      const session = getSession(sessionId);
      return Boolean(session
        && (backgroundWork.hasPending(sessionId) || session.backgroundReplyPending));
    },
    // 保留页面排队卡，直到原进程的 SDK 消费输入。
    queuesInput: () => true,
  },
  listBackgroundWork: listClaudeSDKBackgroundWork,
  stopBackgroundTask: stopClaudeSDKTask,
  /** Whether the session has work that must not be reclaimed; an idle-resident process has none. */
  hasSessionWork: (sessionId: string) => Boolean(getSession(sessionId)?.hasWork?.()),
  /** Refuses new turns while the session is archived or deleted. */
  closeSessionAdmission: (sessionId: string) => { closedAdmissions.add(sessionId); },
  openSessionAdmission: (sessionId: string) => { closedAdmissions.delete(sessionId); },
  /** Lets the session's process go, such as an idle-resident one. */
  releaseSession: (sessionId: string) => {
    const session = getSession(sessionId);
    session?.releaseInput?.();
    session?.abortProcess?.();
  },
};
