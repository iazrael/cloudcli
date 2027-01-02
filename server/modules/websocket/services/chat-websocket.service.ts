import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import type { WebSocket } from 'ws';


import { BUILT_IN_SLASH_COMMANDS, commandsService } from '@/modules/commands/index.js';
import { botsDb, projectsDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { isProjectForceDeleting } from '@/modules/projects/index.js';
import { MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION, providerCapabilitiesService, providerModelsService, providerSkillsService, sessionsService, sideQuestionsService } from '@/modules/providers/index.js';
import { chatRunRegistry } from '@/modules/websocket/services/chat-run-registry.service.js';
import { connectedClients, WS_OPEN_STATE } from '@/modules/websocket/services/websocket-state.service.js';
import { getGlobalImageAssetsDir, isImageAttachmentDescriptor, normalizeAttachmentDescriptors, type ChatAttachmentDescriptor } from '@/shared/image-attachments.js';
import type {
  ActiveBackgroundTask,
  AnyRecord,
  ApprovalNoteStatus,
  AuthenticatedWebSocketRequest,
  BotRunSource,
  LLMProvider,
  NormalizedMessage,
  ProviderPermissionDecision,
  ProviderRuntimeWriter,
  RunOutcomeReason,
  SessionDynamicMcpServer,
  SideQuestion,
  SideQuestionEvent,
  SideQuestionOutcome,
  SideQuestionRequest,
  SideQuestionSink } from '@/shared/types.js';
import { createNormalizedMessage, parseIncomingJsonObject, readObjectRecord, SIDE_QUESTION_ID_PATTERN } from '@/shared/utils.js';
import { AppError, isRetiredProvider, PROVIDER_RETIRED_MESSAGE, resolveCodexExecutionPolicy } from '@/shared/index.js';
import { notifyRunFailed } from '@/modules/notifications/index.js';

import { isValidReplaySeq, isValidStreamEpoch } from '../../../../shared/protocol/frameNarrowing.js';

/**
 * Trust boundary for client-supplied image attachments: chat.send options come
 * straight from the browser, and the provider runtimes read the referenced
 * files off disk (Claude base64-encodes them into the prompt). Only images
 * that live directly inside the global upload store (`~/.cloudcli/assets`,
 * where POST /api/assets/images puts them) are allowed through — anything
 * else (absolute paths elsewhere, traversal, subdirectories) is dropped.
 *
 * Exported for tests; `assetsRootOverride` exists only for them.
 */
export function filterAttachmentsToUploadStore(
  attachments: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  const assetsRoot = path.resolve(assetsRootOverride ?? getGlobalImageAssetsDir());

  return normalizeAttachmentDescriptors(attachments).filter((descriptor) => {
    // Relative paths are anchored in the store; absolute ones must already be in it.
    const resolved = path.resolve(assetsRoot, descriptor.path);
    const relative = path.relative(assetsRoot, resolved);
    const isDirectChild =
      relative.length > 0 &&
      !relative.startsWith('..') &&
      !path.isAbsolute(relative) &&
      !relative.includes(path.sep) &&
      !relative.includes('/');

    if (!isDirectChild) {
      console.warn(`[Chat] Dropping attachment outside the upload store: ${descriptor.path}`);
    }
    return isDirectChild;
  });
}

/** Backward-compatible image filter consumed by existing websocket tests. */
export function filterImagesToUploadStore(
  images: unknown,
  assetsRootOverride?: string,
): ChatAttachmentDescriptor[] {
  return filterAttachmentsToUploadStore(images, assetsRootOverride);
}

/** Application boundary for dispatching provider runs and approvals. */
export type ProviderRuntimeGateway = {
  hasRuntime(provider: string): boolean;
  /** 运行时支持输入确认，无法安全续轮时继续等待，避免停止后台任务。 */
  supportsInputAcceptance?(provider: LLMProvider): boolean;
  run(
    provider: LLMProvider,
    command: string,
    options: AnyRecord,
    writer: ProviderRuntimeWriter,
  ): Promise<unknown>;
  abort(provider: LLMProvider, sessionId: string): Promise<boolean>;
  stopBackgroundTask(provider: LLMProvider, sessionId: string, taskId: string): Promise<boolean>;
  /** 把消息送进在途回合（steering）；false 表示没有能接它的回合。 */
  steer(provider: LLMProvider, sessionId: string, command: string, options: { messageId: string; images?: unknown; files?: unknown; answeredQuestions?: unknown }): Promise<boolean>;
  /** 旁路问题：由 provider 自身会话的只读 fork 回答；永不 reject，失败走 error outcome。 */
  askSideQuestion(provider: LLMProvider, request: SideQuestionRequest, sink: SideQuestionSink): Promise<SideQuestionOutcome>;
  /** Whether a provider runtime still holds background work for the session after its turn ended. */
  hasBackgroundWork(sessionId: string): boolean;
  /** Full provider activity, including resident initialization, reports and approvals. */
  hasSessionWork?(sessionId: string): boolean;
  /** Narrower than `hasBackgroundWork`: only work whose end the runtime broadcasts, including the reply after it. */
  isBackgroundWorkPending(sessionId: string): boolean;
  resolveToolApproval(requestId: string, payload: ProviderPermissionDecision): void;
  getPendingApprovalsForSession(sessionId: string): unknown[];
  getApprovalNoteStatusesForSession?(sessionId: string): ApprovalNoteStatus[];
  getBackgroundTasksForSession?(sessionId: string): ActiveBackgroundTask[];
  /** False when the session's background work is held by a runtime that can no longer stop it. */
  canInterruptBackgroundWork?(sessionId: string): boolean;
  /** False when the provider takes a new turn alongside the session's background work. */
  backgroundWorkQueuesInput?(provider: LLMProvider, sessionId: string): boolean;
};

type ChatWebSocketDependencies = {
  /** Central dispatcher for every provider SDK/CLI runtime. */
  runtime: ProviderRuntimeGateway;
};

export type ExecutionSessionLease = {
  cwd?: string;
  permissionMode?: string;
  settle(result: { stopped: boolean; success: boolean; aborted?: boolean; error?: string }): Promise<void>;
};

export type BotSessionTurnInput = {
  /** User bound to the resident MCP bridge, including queued sends without a socket. */
  mcpOwner?: number | null;
  userId?: number | null;
  sessionId: string;
  provider: LLMProvider;
  botId: string;
  providerSessionId: string | null;
  command: string;
  source: BotRunSource;
  existingBotRunToken?: string;
  permissionMode?: string;
  /** Explicit remote permission ceiling (used by IM turns so stored Web session modes never leak). */
  permissionCeiling?: string;
  /** Whitelist flag allowing validated IM slash commands / Skills to bypass Bot Context envelope wrapping. */
  allowSlashPassthrough?: boolean;
};

export type BotSessionTurnPreparation =
  | {
      allowed: true;
      command: string;
      /** Optional L0-only fixed system prompt injected via native engine channels (Claude/Codex). */
      botSystemPrompt?: string;
      sessionMcpServers: SessionDynamicMcpServer[];
      permissionMode?: string;
      /** Refreshes the per-Bot single-flight lease idle watchdog while streaming. */
      heartbeat?: () => void;
      release(outcome?: { compacted?: boolean; successful?: boolean; userInputPersisted?: boolean }): void;
    }
  | {
      allowed: false;
      busy: boolean;
      code: string;
      error: string;
    };

export type BotSessionTurnHook = (
  input: BotSessionTurnInput,
) => Promise<BotSessionTurnPreparation>;

let executionSessionHook: ((sessionId: string, prompt: string, requestedPermissionMode?: string) => Promise<ExecutionSessionLease | null>) | null = null;
let botSessionTurnHook: BotSessionTurnHook | null = null;

/**
 * Injected by the server composition root (`server/index.ts`) so manual
 * interactive sends inside worker sessions are governed by the execution kernel
 * without introducing a reverse import from websocket to execution.
 */
export function setExecutionSessionHook(
  hook: ((sessionId: string, prompt: string, requestedPermissionMode?: string) => Promise<ExecutionSessionLease | null>) | null,
): void {
  executionSessionHook = hook;
}

/**
 * Injected by the server composition root (`server/index.ts`) so Bot sessions
 * enforce per-`botId` single-flight locking, assemble L0/wakeup context, and
 * attach session-scoped `cloudcli-bot` MCP without reverse imports into `bots`.
 */
export function setBotSessionTurnHook(hook: BotSessionTurnHook | null): void {
  botSessionTurnHook = hook;
}

const CLIENT_RESERVED_RUNTIME_OPTIONS = new Set([
  'cwd',
  'projectPath',
  'forceNewSession',
  'residentBetweenTurns',
  'suppressNotifications',
  'toolOutput',
  'onInputAccepted',
  'onBeforeInputAccepted',
  'onUserInputPersisted',
  'taskContinuation',
  'taskExecutionContext',
  'taskContinuationContext',
  'taskContinuationLifecycle',
  'taskContinuationTarget',
  'sessionMcpServers',
  'botSystemPrompt',
  'botRunSource',
  'botRunToken',
  'onBeforeEngineLaunch',
  'unattendedApprovalTimeoutMs',
  'onRunCreated',
  'onOutboundEvent',
  'permissionCeiling',
  'allowSlashPassthrough',
  'strictPermissionMode',
  'readOnlySandbox',
  'autoDenyPermissionRequests',
  'interactiveVoice',
  'onInteractiveVoiceLaunch',
]);


/** Removes options that only the server may use to resume or register tasks. */
function readClientRuntimeOptions(value: unknown): AnyRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return Object.fromEntries(
    Object.entries(value).filter(([key]) => !CLIENT_RESERVED_RUNTIME_OPTIONS.has(key)),
  );
}

/**
 * Validates the optional client-supplied `turnBaseRowId` anchor on `chat.send`
 * and `chat.edit-send`. `null` explicitly denotes the first turn of an empty
 * session; invalid or oversized strings are ignored so the turn falls back to
 * tail-append without failing the request.
 */
function readOptionalTurnBaseRowId(value: unknown): string | null | undefined {
  if (value === null) {
    return null;
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 256) {
    return undefined;
  }
  return trimmed;
}

/** The session title the client put in its send options, if any. */
function readSessionSummary(options: unknown): string | null {
  const summary = options && typeof options === 'object' ? (options as AnyRecord).sessionSummary : undefined;
  return typeof summary === 'string' && summary.trim() ? summary.trim() : null;
}

/**
 * Extracts the authenticated request user id in the formats currently produced
 * by platform and OSS auth code paths.
 */
function readRequestUserId(
  request: AuthenticatedWebSocketRequest | undefined
): string | number | null {
  const user = request?.user;
  if (!user) {
    return null;
  }

  if (typeof user.id === 'string' || typeof user.id === 'number') {
    return user.id;
  }

  if (typeof user.userId === 'string' || typeof user.userId === 'number') {
    return user.userId;
  }

  return null;
}

function readTaskOwnerId(userId: string | number | null): number | null {
  const parsed = typeof userId === 'number' ? userId : Number(userId);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : null;
}

// The id a steered message is tracked by becomes its transcript uuid, so it has
// to be one.
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The attachments a steer names, from any of the option keys clients use,
 * narrowed to files in the upload store and with duplicates dropped.
 */
function readVerifiedAttachments(clientOptions: AnyRecord): ChatAttachmentDescriptor[] {
  const candidates = [
    ...normalizeAttachmentDescriptors(clientOptions.images),
    ...normalizeAttachmentDescriptors(clientOptions.files),
    ...normalizeAttachmentDescriptors(clientOptions.attachments),
  ];
  const verified = filterAttachmentsToUploadStore(candidates);
  return verified.filter(
    (descriptor, index, all) => all.findIndex((candidate) => candidate.path === descriptor.path) === index,
  );
}

/**
 * Handles `chat.steer`: delivers a message into the session's running turn
 * instead of starting a new one. The model reads it at its next tool-call
 * boundary and carries on; the provider echoes it on the run's stream at that
 * moment, which is how every attached tab learns it was read. The sender gets
 * `chat_steer_accepted` once the provider has taken it.
 *
 * Refused with `STEER_UNAVAILABLE` (naming the `messageId`) when no turn can
 * take it: the run has ended, its turn has already been reported complete, or
 * the provider cannot write into a running turn. The client then sends the
 * message the ordinary way, so nothing typed is lost to the race.
 */
async function handleChatSteer(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.steer');
  if (!resolved) {
    return;
  }

  const { sessionId, provider } = resolved;
  const requestedId = typeof data.messageId === 'string' ? data.messageId.trim() : '';
  const messageId = UUID_PATTERN.test(requestedId) ? requestedId : randomUUID();
  const content = typeof data.content === 'string' ? data.content : '';
  const clientOptions = (data.options ?? {}) as AnyRecord;
  const attachments = readVerifiedAttachments(clientOptions);

  if (!content.trim() && attachments.length === 0) {
    sendProtocolError(ws, 'MESSAGE_REQUIRED', 'chat.steer requires a message.', sessionId, { messageId });
    return;
  }

  const run = chatRunRegistry.getRun(sessionId);
  const steered = run?.status === 'running'
    ? await dependencies.runtime.steer(provider, sessionId, content, {
      images: attachments.filter(isImageAttachmentDescriptor),
      files: attachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor)),
      messageId,
      // Read by the provider alone: it decides what an answer to its engine's
      // question looks like, or sends the text as any other message.
      answeredQuestions: clientOptions.answeredQuestions,
    })
    : false;

  if (!steered) {
    sendProtocolError(
      ws,
      'STEER_UNAVAILABLE',
      `Session "${sessionId}" has no running turn to send the message into.`,
      sessionId,
      { messageId },
    );
    return;
  }

  // Tells the sender the message is on its way into the turn. From here it is
  // the run's: the echo when Claude reads it, or the run ending without it.
  sendJson(ws, {
    kind: 'chat_steer_accepted',
    sessionId,
    messageId,
    timestamp: new Date().toISOString(),
  });
}

/**
 * Reports a `chat.side_question` refusal to the asking socket only, in the
 * same `kind` other side-question events use, so the client does not need a
 * second error shape for "this side question never started".
 *
 * `sideQuestion` carries the existing row on a duplicate id, so the asker
 * upserts its real state instead of marking a good answer failed.
 */
function sendSideQuestionError(
  ws: WebSocket,
  sessionId: string,
  sideQuestionId: string,
  error: string,
  sideQuestion?: SideQuestion,
): void {
  const event: SideQuestionEvent = {
    kind: 'side_question',
    sessionId,
    sideQuestionId,
    phase: 'error',
    error,
    sideQuestion,
    timestamp: new Date().toISOString(),
  };
  sendJson(ws, event);
}

/**
 * A side question's whole text sits in a service-memory row for as long as
 * the session lives, and every character of it broadcasts to every connected
 * tab on `started`. No model takes an input anywhere near this large either,
 * so refusing past it costs nothing a real question would ever hit.
 */
const MAX_SIDE_QUESTION_LENGTH = 100_000;

/**
 * Handles `chat.side_question`: asks a question on the side while a turn
 * runs, or while only background work runs. Unlike `chat.send`, it never
 * calls `chatRunRegistry.startRun`, so it never competes with (or waits
 * behind) the session's main turn.
 *
 * The provider-native session id and project path come from the session row,
 * never from the client; only the question, its id and the model come from
 * the frame.
 */
function handleChatSideQuestion(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
): void {
  const sideQuestionId = typeof data.sideQuestionId === 'string' ? data.sideQuestionId : '';
  const idLooksValid = SIDE_QUESTION_ID_PATTERN.test(sideQuestionId);
  const rawSessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';

  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.side_question');
  if (!resolved) {
    // resolveSendTarget already sent its own protocol_error; a valid-looking
    // id additionally gets the side-question-shaped refusal the client reads
    // to clear a pending pair it drew optimistically.
    if (idLooksValid) {
      sendSideQuestionError(ws, rawSessionId, sideQuestionId, 'chat.side_question could not be started for that session.');
    }
    return;
  }

  const { sessionId, session, provider } = resolved;

  if (!idLooksValid) {
    sendSideQuestionError(ws, sessionId, sideQuestionId, 'sideQuestionId must be 1 to 100 characters of [A-Za-z0-9_-].');
    return;
  }

  if (!providerCapabilitiesService.getProviderCapabilities(provider).supportsSideQuestions) {
    sendSideQuestionError(ws, sessionId, sideQuestionId, `Provider "${provider}" has no side questions.`);
    return;
  }

  const question = typeof data.question === 'string' ? data.question.trim() : '';
  if (!question) {
    sendSideQuestionError(ws, sessionId, sideQuestionId, 'chat.side_question requires a non-empty question.');
    return;
  }

  if (question.length > MAX_SIDE_QUESTION_LENGTH) {
    sendSideQuestionError(
      ws,
      sessionId,
      sideQuestionId,
      `chat.side_question question must be at most ${MAX_SIDE_QUESTION_LENGTH} characters.`,
    );
    return;
  }

  // Looked up across every session, not just this one, so a duplicate from
  // another session is refused instead of leaking into it. The existing
  // question is only attached to the refusal when it belongs to the asker's
  // own session — never leak another session's question to this one.
  const existing = sideQuestionsService.getById(sideQuestionId);
  if (existing) {
    sendSideQuestionError(
      ws,
      sessionId,
      sideQuestionId,
      'A side question with that id already exists.',
      existing.sessionId === sessionId ? existing : undefined,
    );
    return;
  }

  // Checked here, not inside `ask`, so the refusal stays asker-only like
  // every other pre-start refusal above — `ask`'s own notify broadcasts to
  // every tab, which is right once a question has actually started, not for
  // one that never will. A slot frees as soon as `ask` settles or `dismiss`
  // removes a running question (both delete from the service's `controllers`
  // that `countRunning` reads).
  if (sideQuestionsService.countRunning(sessionId) >= MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION) {
    sendSideQuestionError(
      ws,
      sessionId,
      sideQuestionId,
      `No more than ${MAX_CONCURRENT_SIDE_QUESTIONS_PER_SESSION} side questions can run at once in a session.`,
    );
    return;
  }

  const options = (data.options ?? {}) as AnyRecord;
  const model = typeof options.model === 'string' && options.model.trim() ? options.model.trim() : null;

  // Not awaited: the frame is accepted as soon as the question is admitted,
  // and the answer streams in through started/delta/done/error broadcasts.
  // `ask` resolves on every runtime/provider failure (an `error` outcome),
  // but a DB error inside it (create/appendAnswer/finish/getById) still
  // rejects the promise; without this `.catch` that is an unhandled
  // rejection, and Node 26 exits the whole process on one of those — every
  // session on the server would go down for one bad `chat.side_question` frame.
  sideQuestionsService
    .ask(
      {
        sessionId,
        provider,
        providerSessionId: session.provider_session_id,
        projectPath: session.project_path,
        sideQuestionId,
        question,
        model,
      },
      dependencies.runtime,
    )
    .catch((error: unknown) => {
      console.error('[Chat] side question "ask" rejected unexpectedly', { sessionId, sideQuestionId, error });
      sendSideQuestionError(ws, sessionId, sideQuestionId, 'chat.side_question failed unexpectedly.');
    });
}

function sendJson(ws: WebSocket, payload: unknown): void {
  if (ws.readyState === WS_OPEN_STATE) {
    ws.send(JSON.stringify(payload));
  }
}

/**
 * Reports a protocol-level failure to the requesting client.
 *
 * Protocol errors deliberately use their own `kind` (instead of the provider
 * `error` message kind) so the frontend can distinguish "your request was
 * invalid" from "the model run produced an error" without inspecting text.
 */
function sendProtocolError(
  ws: WebSocket,
  code: string,
  error: string,
  sessionId?: string,
  details?: Record<string, unknown>
): void {
  sendJson(ws, {
    kind: 'protocol_error',
    code,
    error,
    sessionId: sessionId ?? null,
    ...(details ?? {}),
    timestamp: new Date().toISOString(),
  });
}

function readRequiredSessionId(data: AnyRecord): string | null {
  const sessionId = typeof data.sessionId === 'string' ? data.sessionId.trim() : '';
  return sessionId.length > 0 ? sessionId : null;
}

/**
 * Reports a runtime crash to the chat stream when the runtime itself never
 * emitted an error message.
 *
 * Without this, a runtime that throws before producing events leaves the UI
 * with nothing but the synthetic terminal `complete` and the failure stays
 * invisible. Runtimes that already reported an error (buffered in the run's
 * event log) are not duplicated.
 *
 * Consumers: `handleChatSend`'s runtime rejection path and
 * `server/modules/websocket/tests/chat-websocket.service.test.ts` (verifies
 * the dedup contract without a full websocket harness).
 */
export function emitRuntimeFailureFallback(
  run: { events: Array<Pick<NormalizedMessage, 'kind'>>; writer: { send: (data: unknown) => void } },
  input: { provider: LLMProvider; sessionId: string; message: string }
): void {
  if (run.events.some((event) => event.kind === 'error')) {
    return;
  }

  run.writer.send(
    createNormalizedMessage({
      sessionId: input.sessionId,
      provider: input.provider,
      kind: 'error',
      isError: true,
      // `content` is what the chat UI renders; `text` keeps parity with
      // provider-level error messages.
      content: input.message,
      text: input.message,
    })
  );
}

/**
 * Handles `chat.send`: resolves the session row (provider, project path, and
 * provider-native id all come from the database — never from the client),
 * registers the run, and dispatches to the provider runtime.
 */
async function handleChatSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  await submitInteractiveChatTurn(ws, userId, data, dependencies);
}

type ResolvedSendTarget = {
  sessionId: string;
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>;
  provider: LLMProvider;
};

/**
 * The session row and provider are always resolved here, never from client
 * configuration. Voice and normal text share the same dispatch path.
 */
function findSendTarget(
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  frameName: string,
): { target: ResolvedSendTarget } | { code: string; reason: string; sessionId?: string } {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    return { code: 'SESSION_ID_REQUIRED', reason: `${frameName} requires a sessionId.` };
  }
  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    return { code: 'SESSION_NOT_FOUND', reason: `Session "${sessionId}" was not found. Create it via POST /api/providers/sessions first.`, sessionId };
  }
  const provider = session.provider as LLMProvider;
  if (isRetiredProvider(provider)) {
    return { code: 'PROVIDER_RETIRED', reason: PROVIDER_RETIRED_MESSAGE, sessionId };
  }
  if (!dependencies.runtime.hasRuntime(provider)) {
    return { code: 'UNSUPPORTED_PROVIDER', reason: `Provider "${provider}" is not available.`, sessionId };
  }
  return { target: { sessionId, session, provider } };
}

function resolveSendTarget(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  frameName: string,
): ResolvedSendTarget | null {
  const resolved = findSendTarget(data, dependencies, frameName);
  if ('target' in resolved) return resolved.target;
  sendProtocolError(ws, resolved.code, resolved.reason, resolved.sessionId);
  return null;
}

async function submitInteractiveChatTurn(
  ws: WebSocket | null,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  extraRuntimeOptions: AnyRecord = {},
) {
  const resolved = findSendTarget(data, dependencies, 'chat.send');
  if (!('target' in resolved)) {
    if (ws) sendProtocolError(ws, resolved.code, resolved.reason, resolved.sessionId);
    return { started: false, error: resolved.reason };
  }
  const { sessionId, session } = resolved.target;
  return dispatchRun(ws, userId, sessionId, session, data, dependencies, extraRuntimeOptions);
}

/** Snapshot of the server-owned destination; shared with the voice coordinator. */
type InteractiveVoiceTurnTarget = Readonly<{
  projectPath: string;
  projectId: string;
  worktreePath: string | null;
  botId: string | null;
  provider: LLMProvider;
  providerSessionId: string | null;
}>;

// Async question cards can outlive the run that emitted them (Codex). Guard
// their live replay rows in addition to runtime-owned synchronous approvals.
// Persisted-history cards also disable the composer before it requests a ticket.
function hasUnansweredQuestion(events: readonly NormalizedMessage[]): boolean {
  const asked = new Set<string>();
  const answered = new Set<string>();
  for (const event of events) {
    if (event.role === 'assistant') {
      for (const question of event.asyncQuestions ?? []) if (question.id) asked.add(question.id);
    } else if (event.role === 'user') {
      for (const answer of event.answeredQuestions ?? []) if (answer.id) answered.add(answer.id);
    }
  }
  return [...asked].some((id) => !answered.has(id));
}

/**
 * Validate the recording destination without taking the Chat run reservation.
 * Voice owns no second authorization space: CloudCLI projects and sessions are
 * installation-wide (there is no per-user owner field on sessions). Require an
 * active authenticated user, then recheck the same server-owned target at launch.
 */
function readVoiceTarget(
  userId: number,
  sessionId: string,
  dependencies: ChatWebSocketDependencies,
  checkBusy: boolean,
): { allowed: true; target: InteractiveVoiceTurnTarget } | { allowed: false; reason: string } {
  if (!Number.isSafeInteger(userId) || userId <= 0 || !userDb.getUserById(userId)) {
    return { allowed: false, reason: 'authorization_expired' };
  }
  const resolved = findSendTarget({ sessionId }, dependencies, 'chat.send');
  if (!('target' in resolved)) {
    return {
      allowed: false,
      reason: resolved.code === 'PROVIDER_RETIRED' ? 'provider_retired' : 'target_rejected',
    };
  }
  const { session, provider } = resolved.target;
  const projectPath = session.project_path;
  const project = projectPath && projectsDb.getProjectPath(projectPath);
  if (session.isArchived || !projectPath || !project || project.isArchived || isProjectForceDeleting(projectPath)) {
    return { allowed: false, reason: 'target_rejected' };
  }
  if (session.bot_id) {
    const bot = botsDb.getById(session.bot_id);
    if (!bot || bot.status !== 'active' || !botSessionTurnHook) {
      return { allowed: false, reason: 'target_rejected' };
    }
    const botProject = projectsDb.getProjectPath(bot.project_path);
    if (!botProject || botProject.isArchived || isProjectForceDeleting(bot.project_path)) {
      return { allowed: false, reason: 'target_rejected' };
    }
  }
  if (hasUnansweredQuestion(chatRunRegistry.getRun(sessionId)?.events ?? [])) {
    return { allowed: false, reason: 'unanswered_questions' };
  }
  if (dependencies.runtime.getPendingApprovalsForSession(sessionId).length > 0
    || sideQuestionsService.countRunning(sessionId) > 0
    || (checkBusy && (chatRunRegistry.getRun(sessionId)?.status === 'running'
      || dependencies.runtime.hasBackgroundWork(sessionId)
      || dependencies.runtime.hasSessionWork?.(sessionId)))) {
    return { allowed: false, reason: 'session_busy' };
  }
  return {
    allowed: true,
    target: Object.freeze({ projectPath, projectId: project.project_id, worktreePath: session.worktree_path,
      botId: session.bot_id, provider, providerSessionId: session.provider_session_id }),
  };
}

// The same normalized persisted history that powers the question cards (not a
// parallel question store). This is Codex-only today. Snapshot the backing file
// around the history read and again at launch so an external edit cannot
// silently reopen a question between validation and the engine takeover.
function voiceQuestionHistoryStamp(sessionId: string): string | null {
  const session = sessionsDb.getSessionById(sessionId);
  if (!session || session.provider !== 'codex') return '';
  const pathName = session.jsonl_path;
  const segments = sessionsDb.getClearedContextSegments(sessionId);
  if (!session.provider_session_id) return JSON.stringify(segments);
  if (!pathName) return null;
  try {
    const stat = fs.statSync(pathName);
    if (!stat.isFile()) return null;
    return JSON.stringify([session.provider_session_id, pathName, stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs, segments]);
  } catch {
    return null;
  }
}

async function hasUnansweredPersistedQuestion(sessionId: string): Promise<boolean> {
  const { messages } = await sessionsService.fetchHistory(sessionId);
  return hasUnansweredQuestion(messages);
}

/** Used by the voice coordinator to validate start and bind ordinary send options. */
export async function validateInteractiveVoiceTurn(
  input: { userId: number; sessionId: string; options?: unknown },
  dependencies: ChatWebSocketDependencies,
): Promise<{ allowed: true; options: AnyRecord; target: InteractiveVoiceTurnTarget; historyStamp: string } | { allowed: false; reason: string }> {
  const resolved = readVoiceTarget(input.userId, input.sessionId, dependencies, true);
  if (!resolved.allowed) return resolved;
  const historyStamp = voiceQuestionHistoryStamp(input.sessionId);
  if (historyStamp === null) return { allowed: false, reason: 'target_rejected' };
  if (resolved.target.provider === 'codex' && (resolved.target.providerSessionId || sessionsDb.getClearedContextSegments(input.sessionId).length > 0)) {
    try {
      if (await hasUnansweredPersistedQuestion(input.sessionId)) {
        return { allowed: false, reason: 'unanswered_questions' };
      }
    } catch {
      return { allowed: false, reason: 'target_rejected' };
    }
    const afterRead = readVoiceTarget(input.userId, input.sessionId, dependencies, true);
    if (!afterRead.allowed || !matchesVoiceTarget(resolved.target, afterRead.target)
      || historyStamp !== voiceQuestionHistoryStamp(input.sessionId)) {
      return { allowed: false, reason: 'target_changed' };
    }
  }
  const record = readObjectRecord(input.options) ?? {};
  const options: AnyRecord = {};
  for (const key of ['model', 'effort', 'permissionMode', 'sessionSummary'] as const) {
    if (record[key] === undefined || record[key] === null) continue;
    if (typeof record[key] !== 'string' || record[key].length > 512) {
      return { allowed: false, reason: 'target_rejected' };
    }
    options[key] = record[key];
  }
  if (typeof options.permissionMode === 'string' &&
      !providerCapabilitiesService.getProviderCapabilities(resolved.target.provider).permissionModes.includes(options.permissionMode)) {
    return { allowed: false, reason: 'target_rejected' };
  }
  const tools = readObjectRecord(record.toolsSettings);
  if (tools) {
    const permitted: AnyRecord = {};
    for (const key of ['allowedTools', 'disallowedTools']) {
      if (tools[key] === undefined) continue;
      const list = tools[key];
      if (!Array.isArray(list) || list.length > 256 || list.some((item) => typeof item !== 'string' || item.length > 512)) {
        return { allowed: false, reason: 'target_rejected' };
      }
      permitted[key] = [...list];
    }
    permitted.skipPermissions = options.permissionMode === 'bypassPermissions' && tools.skipPermissions === true;
    options.toolsSettings = permitted;
  }
  if (record.attachments !== undefined) {
    if (!Array.isArray(record.attachments) || record.attachments.length > 20) {
      return { allowed: false, reason: 'target_rejected' };
    }
    const verified = filterAttachmentsToUploadStore(record.attachments);
    if (verified.length > 0) {
      options.attachments = verified;
    }
  }
  options.skipPermissions = options.permissionMode === 'bypassPermissions' && record.skipPermissions === true;
  return { ...resolved, options, historyStamp };
}

function matchesVoiceTarget(a: InteractiveVoiceTurnTarget, b: InteractiveVoiceTurnTarget): boolean {
  return a.projectPath === b.projectPath && a.projectId === b.projectId
    && a.worktreePath === b.worktreePath && a.botId === b.botId && a.provider === b.provider
    && a.providerSessionId === b.providerSessionId;
}

const BUILT_IN_VOICE_COMMAND_SET: ReadonlySet<string> = new Set(
  BUILT_IN_SLASH_COMMANDS.map((command) => command.name.toLowerCase()),
);

/**
 * Checks whether a trimmed voice submission begins with a known command for
 * CloudCLI or the session's provider (built-in commands, engine-native slash
 * commands, discovered skills, or custom Markdown commands). Ordinary text
 * starting with `/` (such as absolute file paths) passes through untouched.
 */
async function isKnownVoiceCommand(
  normalized: string,
  target: { provider: LLMProvider; workspacePath: string },
): Promise<boolean> {
  const firstWhitespace = normalized.search(/\s/);
  const firstToken = (firstWhitespace > 0 ? normalized.slice(0, firstWhitespace) : normalized).toLowerCase();
  const isSlashToken = firstToken.startsWith('/');
  const isCodexSkillToken = target.provider === 'codex' && firstToken.startsWith('$');
  if (!isSlashToken && !isCodexSkillToken) {
    return false;
  }

  if (isSlashToken) {
    if (BUILT_IN_VOICE_COMMAND_SET.has(firstToken)) {
      return true;
    }
    if (providerCapabilitiesService.getProviderNativeSlashCommands(target.provider).includes(firstToken)) {
      return true;
    }
  }

  try {
    const skills = await providerSkillsService.listProviderSkills(target.provider, {
      workspacePath: target.workspacePath,
    });
    if (skills.some((skill) => skill.command.toLowerCase() === firstToken)) {
      return true;
    }
  } catch (error) {
    console.warn('[Voice] Failed to list provider skills during command check:', error);
  }

  if (isSlashToken) {
    try {
      const customCommands = await commandsService.listCustomCommands(target.workspacePath);
      if (customCommands.some((command) => command.name.toLowerCase() === firstToken)) {
        return true;
      }
    } catch (error) {
      console.warn('[Voice] Failed to list custom commands during command check:', error);
    }
  }

  return false;
}

/**
 * Voice coordinator's interactive submission, not the detached/scheduled path.
 * Its caller supplies a synchronous durable CAS to claim a runId at the last
 * possible point before launch. No caller can replay an uncertain external run.
 * Receipt means that the existing Chat gateway admitted the turn, not that an
 * external provider wrote its transcript or completed successfully.
 */
export async function submitInteractiveVoiceTurn(
  input: {
    userId: number; sessionId: string; content: string; options?: unknown;
    target: InteractiveVoiceTurnTarget;
    onLaunchAccepted?: (runId: string) => void;
    onBeforeEngineLaunch: (info: { runId: string; appSessionId: string }) => boolean;
  },
  dependencies: ChatWebSocketDependencies,
): Promise<{ accepted: boolean; runId?: string; reason?: string; uncertain?: boolean }> {
  const validated = await validateInteractiveVoiceTurn(input, dependencies);
  if (!validated.allowed) return { accepted: false, reason: validated.reason };
  if (!matchesVoiceTarget(input.target, validated.target)) return { accepted: false, reason: 'target_changed' };
  // Validation reads the normalized text; the submitted message keeps the composer's
  // original spacing so a merged draft's first-line indentation survives.
  const content = input.content;
  const normalized = content.trim();
  if (!normalized) {
    return { accepted: false, reason: 'empty_audio' };
  }
  if (normalized.length > 32_768) {
    return { accepted: false, reason: 'message_too_long' };
  }
  // Reject only real CloudCLI / provider commands and skills rather than every
  // leading `/`, so drafts beginning with absolute file paths still send normally.
  const workspacePath = validated.target.worktreePath || validated.target.projectPath;
  if (await isKnownVoiceCommand(normalized, { provider: validated.target.provider, workspacePath })) {
    return { accepted: false, reason: 'command_not_supported' };
  }

  return new Promise((resolve) => {
    let runId: string | undefined;
    let launchClaimed = false;
    let done = false;
    const settle = (result: { accepted: boolean; runId?: string; reason?: string; uncertain?: boolean }) => {
      if (done) return;
      done = true;
      resolve(result);
    };
    // An explicit timeout must not turn a later async dispatch into a launch.
    const timer = setTimeout(() => {
      settle({ accepted: false, ...(runId ? { runId } : {}), uncertain: launchClaimed, reason: 'Voice submission status is unknown.' });
    }, 15_000);
    timer.unref?.();

    const onAccepted = () => {
      if (done || !launchClaimed || !runId) return;
      clearTimeout(timer);
      try {
        input.onLaunchAccepted?.(runId);
      } catch {
        settle({ accepted: false, runId, uncertain: true, reason: 'Voice acceptance could not be persisted.' });
        return;
      }
      settle({ accepted: true, runId });
    };

    void submitInteractiveChatTurn(
      null, input.userId, { type: 'chat.send', sessionId: input.sessionId, content, options: validated.options },
      dependencies,
      {
        interactiveVoice: true,
        onRunCreated: (info: { runId: string }) => { runId = info.runId; },
        onBeforeEngineLaunch: () => {
          const current = readVoiceTarget(input.userId, input.sessionId, dependencies, false);
          if (done || !runId || !current.allowed || !matchesVoiceTarget(input.target, current.target)
            || validated.historyStamp !== voiceQuestionHistoryStamp(input.sessionId)) {
            return { allowed: false, reason: !current.allowed ? current.reason : 'target_changed' };
          }
          try {
            launchClaimed = input.onBeforeEngineLaunch({ runId, appSessionId: input.sessionId });
          } catch {
            return { allowed: false, reason: 'target_rejected' };
          }
          return launchClaimed ? { allowed: true } : { allowed: false, reason: 'voice_busy' };
        },
        // Claude has an explicit SDK input-consumed callback; other runtimes
        // expose gateway acceptance only, so never claim durable engine delivery.
        ...(dependencies.runtime.supportsInputAcceptance?.(validated.target.provider)
          ? { onInputAccepted: onAccepted, onBeforeInputAccepted: () => !done }
          : { onInteractiveVoiceLaunch: onAccepted }),
      },
    ).then((result) => {
      clearTimeout(timer);
      const rejectedReason = result.busy ? 'session_busy' : result.error ?? 'target_rejected';
      settle({ accepted: false, ...(runId ? { runId } : {}), uncertain: launchClaimed,
        reason: launchClaimed ? 'check_history' : rejectedReason });
    }, () => {
      clearTimeout(timer);
      settle({ accepted: false, ...(runId ? { runId } : {}), uncertain: launchClaimed, reason: 'check_history' });
    });
  });
}

/**
 * Registers the run and hands the turn to the provider runtime.
 *
 * `extraRuntimeOptions` is how an edited message asks the provider to resume
 * partway instead of continuing from the tip; a normal send passes nothing.
 */
/**
 * Diagnoses a run whose project folder is not on this machine (ENOENT/ENOTDIR
 * only; anything else stays the runtime's own error to report). Returns the
 * user-facing sentence, or null when the directory exists.
 *
 * Synchronous on purpose, like the Shell tab's own project-path check: the
 * runtime still starts in the same tick as before, so nothing that races a
 * send (an abort, a second frame) sees a new window.
 */
function describeMissingWorkingDirectory(workingDirectory: unknown): string | null {
  // Without a directory the runtimes fall back to the server's own cwd. Only
  // an empty value counts, because that is the runtimes' own truthiness test.
  if (typeof workingDirectory !== 'string' || !workingDirectory) {
    return null;
  }

  try {
    if (fs.statSync(workingDirectory).isDirectory()) {
      return null;
    }
  } catch (error) {
    // Only "nothing there" is diagnosed here; anything else (e.g. EACCES) is
    // left for the runtime to report as it always has.
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      return null;
    }
  }

  return `Project folder "${workingDirectory}" was not found on this machine. The session may have been `
    + 'created in WSL or on another computer, or the folder was moved or deleted. Restore the folder, '
    + 'or continue the session where the folder exists.';
}

async function dispatchRun(
  ws: WebSocket | null,
  userId: string | number | null,
  sessionId: string,
  session: NonNullable<ReturnType<typeof sessionsDb.getSessionById>>,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies,
  extraRuntimeOptions: AnyRecord = {},
  beforeRun?: (run: NonNullable<ReturnType<typeof chatRunRegistry.startRun>>) => void | Promise<void>,
): Promise<{
  started: boolean;
  busy?: boolean;
  error: string | null;
  engineTurnId?: string;
  terminalStatus?: 'completed' | 'failed' | 'interrupted' | 'unknown';
  endReason?: RunOutcomeReason | null;
  userInputPersisted?: boolean;
}> {
  const provider = session.provider as LLMProvider;

  if (session.project_path && isProjectForceDeleting(session.project_path)) {
    const message = 'The project is being permanently deleted.';
    if (ws) {
      sendProtocolError(ws, 'PROJECT_FORCE_DELETING', message, sessionId);
    }
    return { started: false, error: message };
  }

  const clientOptions = readClientRuntimeOptions(data.options);
  const rawCommand = typeof data.content === 'string' ? data.content : '';
  const initialPermissionMode = typeof clientOptions.permissionMode === 'string' && clientOptions.permissionMode.trim()
    ? clientOptions.permissionMode.trim()
    : (typeof session.permission_mode === 'string' && session.permission_mode.trim() ? session.permission_mode : undefined);

  let effectiveCommand = rawCommand;
  let botSystemPrompt: string | undefined;
  let botSessionMcpServers: SessionDynamicMcpServer[] = [];
  let botPermissionModeOverride: string | undefined;
  let botHeartbeat: (() => void) | undefined;
  let releaseBotTurn: ((outcome?: { compacted?: boolean; successful?: boolean; userInputPersisted?: boolean }) => void) | null = null;

  if (session.bot_id) {
    if (!botSessionTurnHook) {
      const message = 'Bot runtime hook is unavailable; refusing to run Bot session without safety controls.';
      if (ws) {
        sendProtocolError(ws, 'BOT_RUNTIME_UNAVAILABLE', message, sessionId);
      }
      return { started: false, error: message };
    }
    const rawSource = extraRuntimeOptions.botRunSource;
    const source: BotRunSource = rawSource === 'scheduled' || rawSource === 'callback' || rawSource === 'im'
      ? rawSource
      : 'interactive';
    const existingBotRunToken = typeof extraRuntimeOptions.botRunToken === 'string'
      ? extraRuntimeOptions.botRunToken
      : undefined;
    const permissionCeiling = typeof extraRuntimeOptions.permissionCeiling === 'string'
      ? extraRuntimeOptions.permissionCeiling
      : undefined;
    const allowSlashPassthrough = extraRuntimeOptions.allowSlashPassthrough === true;

    const mcpOwner = source === 'interactive' ? readTaskOwnerId(userId) : null;
    const prepared = await botSessionTurnHook({
      mcpOwner,
      userId: ws || extraRuntimeOptions.interactiveVoice === true ? mcpOwner : null,
      sessionId,
      provider,
      botId: session.bot_id,
      providerSessionId: session.provider_session_id,
      command: rawCommand,
      source,
      existingBotRunToken,
      permissionMode: initialPermissionMode,
      ...(permissionCeiling !== undefined ? { permissionCeiling } : {}),
      ...(allowSlashPassthrough ? { allowSlashPassthrough: true } : {}),
    });
    if (!prepared.allowed) {
      if (ws) {
        sendProtocolError(ws, prepared.code, prepared.error, sessionId);
      }
      return {
        started: false,
        ...(prepared.busy ? { busy: true } : {}),
        error: prepared.error,
      };
    }

    effectiveCommand = prepared.command;
    botSystemPrompt = prepared.botSystemPrompt;
    botSessionMcpServers = prepared.sessionMcpServers;
    botPermissionModeOverride = prepared.permissionMode;
    botHeartbeat = prepared.heartbeat;
    releaseBotTurn = prepared.release;
  }

  const baseRowId = readOptionalTurnBaseRowId(data.turnBaseRowId);

  const autoDenyPermissionRequests = extraRuntimeOptions.autoDenyPermissionRequests === true;
  const rawUnattendedApprovalTimeoutMs = extraRuntimeOptions.unattendedApprovalTimeoutMs;
  const unattendedApprovalTimeoutMs = typeof rawUnattendedApprovalTimeoutMs === 'number'
    && Number.isFinite(rawUnattendedApprovalTimeoutMs)
    && rawUnattendedApprovalTimeoutMs > 0
    ? rawUnattendedApprovalTimeoutMs
    : null;
  const pendingApprovalTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const clearPendingApprovalTimers = () => {
    for (const timer of pendingApprovalTimers.values()) {
      clearTimeout(timer);
    }
    pendingApprovalTimers.clear();
  };
  const onPermissionLifecycle = (autoDenyPermissionRequests || unattendedApprovalTimeoutMs !== null)
    ? (event: { kind: 'requested' | 'cancelled'; requestId: string; toolName?: string }) => {
        if (event.kind === 'cancelled') {
          const timer = pendingApprovalTimers.get(event.requestId);
          if (timer) {
            clearTimeout(timer);
            pendingApprovalTimers.delete(event.requestId);
          }
          return;
        }
        if (autoDenyPermissionRequests) {
          queueMicrotask(() => {
            if (typeof dependencies.runtime.resolveToolApproval === 'function') {
              dependencies.runtime.resolveToolApproval(event.requestId, {
                allow: false,
                message: 'Autonomous read-only check denies mutating or interactive tools; use read-only inspection and call bot_agenda to settle.',
              });
            }
          });
          return;
        }
        if (unattendedApprovalTimeoutMs === null) {
          return;
        }
        // Keep the initial deadline for each requestId so periodic engine
        // re-announcements (such as ZCode reminders) cannot extend wait time forever.
        if (pendingApprovalTimers.has(event.requestId)) {
          return;
        }
        const timer = setTimeout(() => {
          pendingApprovalTimers.delete(event.requestId);
          const seconds = Math.max(1, Math.round(unattendedApprovalTimeoutMs / 1000));
          const toolLabel = event.toolName ? ` (${event.toolName})` : '';
          console.warn('[Chat] Unattended approval timed out; denying permission request', {
            sessionId,
            provider,
            requestId: event.requestId,
            toolName: event.toolName,
            timeoutMs: unattendedApprovalTimeoutMs,
          });
          if (typeof dependencies.runtime.resolveToolApproval === 'function') {
            const timeoutSourceLabel = extraRuntimeOptions.botRunSource === 'im'
              ? 'IM run'
              : 'Unattended scheduled run';
            dependencies.runtime.resolveToolApproval(event.requestId, {
              allow: false,
              message: `${timeoutSourceLabel} timed out waiting for approval${toolLabel} after ${seconds}s.`,
            });
          }
        }, unattendedApprovalTimeoutMs);
        timer.unref?.();
        pendingApprovalTimers.set(event.requestId, timer);
      }
    : undefined;

  let compactedInTurn = false;
  const onCompactionLifecycle = releaseBotTurn
    ? (event: { phase: 'running' | 'done' | 'failed'; trigger?: 'manual' | 'auto' }) => {
        if (event.phase === 'done') {
          compactedInTurn = true;
        } else if (event.phase === 'failed') {
          compactedInTurn = false;
        }
      }
    : undefined;

  const externalOnOutboundEvent = typeof extraRuntimeOptions.onOutboundEvent === 'function'
    ? (extraRuntimeOptions.onOutboundEvent as (message: NormalizedMessage) => void)
    : undefined;
  let lastBotHeartbeatAtMs = 0;
  const onOutboundEvent = (externalOnOutboundEvent || botHeartbeat)
    ? (message: NormalizedMessage) => {
        if (botHeartbeat) {
          const nowMs = Date.now();
          if (nowMs - lastBotHeartbeatAtMs >= 5000) {
            lastBotHeartbeatAtMs = nowMs;
            botHeartbeat();
          }
        }
        externalOnOutboundEvent?.(message);
      }
    : undefined;

  const run = chatRunRegistry.startRun({
    appSessionId: sessionId,
    provider,
    providerSessionId: session.provider_session_id,
    connection: ws,
    userId,
    // The composer sends the title it shows; a stored name is the fallback.
    sessionName: readSessionSummary(data.options) ?? session.custom_name,
    ...(baseRowId !== undefined ? { baseRowId } : {}),
    ...(onPermissionLifecycle ? { onPermissionLifecycle } : {}),
    ...(onCompactionLifecycle ? { onCompactionLifecycle } : {}),
    ...(onOutboundEvent ? { onOutboundEvent } : {}),
  });

  if (!run) {
    releaseBotTurn?.();
    if (ws) {
      sendProtocolError(
        ws,
        'RUN_IN_PROGRESS',
        `Session "${sessionId}" already has a run in progress.`,
        sessionId
      );
    }
    return { started: false, busy: true, error: 'A run is already in progress for this session.' };
  }

  if (typeof extraRuntimeOptions.onRunCreated === 'function') {
    try {
      (extraRuntimeOptions.onRunCreated as (info: { runId: string; appSessionId: string }) => void)({
        runId: run.runId,
        appSessionId: sessionId,
      });
    } catch (error) {
      console.warn('[Chat] onRunCreated observer failed:', error);
    }
  }

  const isInteractiveVoice = extraRuntimeOptions.interactiveVoice === true;
  const onInputAccepted = extraRuntimeOptions.onInputAccepted;
  let inputAccepted = typeof onInputAccepted !== 'function';
  let voiceUserPromptEmitted = false;
  let liveVoiceImages: Array<{ path: string; name?: string }> | undefined;
  let liveVoiceFiles: Array<{ path: string; name?: string; mimeType?: string; size?: number }> | undefined;
  const emitInteractiveVoiceUserPrompt = () => {
    if (!isInteractiveVoice || voiceUserPromptEmitted || !rawCommand) return;
    voiceUserPromptEmitted = true;
    run.writer.send({
      id: `local_voice_${run.runId}`,
      kind: 'text',
      role: 'user',
      content: rawCommand,
      provider,
      sessionId,
      timestamp: new Date().toISOString(),
      ...(liveVoiceImages?.length ? { images: liveVoiceImages } : {}),
      ...(liveVoiceFiles?.length ? { files: liveVoiceFiles } : {}),
    });
  };
  let deferred = false;
  let launchRevoked = false;
  let runtimeReportedInputPersisted = false;
  let userInputPersisted = false;
  let failure: string | null = null;
  let runtimeOutcome: unknown;
  let taskRunToken: string | null = null;
  let revokeTaskCapability: ((token: string) => boolean) | null = null;
  let executionLease: ExecutionSessionLease | null = null;
  try {
    sessionsDb.touchSession(sessionId);

    const command = effectiveCommand;

    // Record what this turn runs with so reopening the session later restores the
    // same model and reasoning effort, and so the resume path has a
    // session-scoped model answer to use. The permission mode joins them
    // (ported from upstream v1.37.11 #1850 server half): reopening the session
    // restores the mode the conversation actually ran with.
    if (typeof clientOptions.model === 'string' && clientOptions.model.trim()) {
      providerModelsService.setSessionModel(provider, sessionId, clientOptions.model);
    }
    if (typeof clientOptions.effort === 'string' && clientOptions.effort.trim()) {
      providerModelsService.setSessionEffort(provider, sessionId, clientOptions.effort);
    }
    // The composer sends the mode it shows. A worker session restored from the
    // server row has no client-side state (localStorage never saw it), so the
    // stored mode fills in — a manual rework turn keeps the task's autonomy
    // instead of silently dropping back to asking for every command.
    const permissionMode = botPermissionModeOverride ?? initialPermissionMode;
    if (permissionMode && extraRuntimeOptions.botRunSource !== 'im') {
      sessionsDb.setSessionPermissionMode(sessionId, permissionMode);
    }

    const attachmentCandidates = [
      ...normalizeAttachmentDescriptors(clientOptions.images),
      ...normalizeAttachmentDescriptors(clientOptions.files),
      ...normalizeAttachmentDescriptors(clientOptions.attachments),
    ];
    const verifiedAttachments = filterAttachmentsToUploadStore(attachmentCandidates);
    const uniqueAttachments = verifiedAttachments.filter(
      (descriptor, index, all) => all.findIndex((candidate) => candidate.path === descriptor.path) === index,
    );
    if (isInteractiveVoice && uniqueAttachments.length > 0) {
      liveVoiceImages = uniqueAttachments
        .filter(isImageAttachmentDescriptor)
        .map((item) => ({
          path: `/api/assets/images/${path.basename(item.path)}`,
          ...(item.name ? { name: item.name } : {}),
        }));
      liveVoiceFiles = uniqueAttachments
        .filter((item) => !isImageAttachmentDescriptor(item))
        .map((item) => ({
          path: `/api/assets/files/${path.basename(item.path)}`,
          ...(item.name ? { name: item.name } : {}),
          ...(item.mimeType ? { mimeType: item.mimeType } : {}),
          ...(item.size !== undefined ? { size: item.size } : {}),
        }));
    }

    // The provider runtimes receive the stable app session id. When their
    // CLI/SDK needs the provider-native id for resume, they resolve it from the
    // session row themselves (sessionsService.resolveProviderSessionId).
    // Brand-new sessions have no provider id yet, so the runtime starts fresh
    // and announces one, which the gateway writer captures and maps back to the
    // app session id.
    const existingExtraMcpServers = Array.isArray(extraRuntimeOptions.sessionMcpServers)
      ? (extraRuntimeOptions.sessionMcpServers as SessionDynamicMcpServer[])
      : [];
    const mergedSessionMcpServers = [...existingExtraMcpServers, ...botSessionMcpServers];
    const clientToolsSettings = readObjectRecord(clientOptions.toolsSettings);
    const extraToolsSettings = readObjectRecord(extraRuntimeOptions.toolsSettings);
    const mergedToolsSettings = (clientToolsSettings || extraToolsSettings)
      ? {
          ...(clientToolsSettings ?? {}),
          ...(extraToolsSettings ?? {}),
        }
      : undefined;
    const clampedBotToolsSettings = botPermissionModeOverride !== undefined && mergedToolsSettings
      ? {
          ...mergedToolsSettings,
          skipPermissions: botPermissionModeOverride === 'bypassPermissions',
        }
      : undefined;

    const runtimeOptions: AnyRecord = {
      ...clientOptions,
      ...extraRuntimeOptions,
      // Attachments are re-validated server-side: only direct children of the
      // global upload store may reach provider runtimes or their file tools.
      attachments: uniqueAttachments,
      images: uniqueAttachments.filter(isImageAttachmentDescriptor),
      files: uniqueAttachments.filter((descriptor) => !isImageAttachmentDescriptor(descriptor)),
      ...(permissionMode ? { permissionMode } : {}),
      // Enforce the Bot's permission ceiling so a client cannot bypass it via
      // top-level `skipPermissions: true` or legacy `toolsSettings.skipPermissions: true`.
      ...(botPermissionModeOverride !== undefined
        ? {
            skipPermissions: botPermissionModeOverride === 'bypassPermissions',
            ...(clampedBotToolsSettings ? { toolsSettings: clampedBotToolsSettings } : {}),
          }
        : {}),
      ...(mergedSessionMcpServers.length > 0 ? { sessionMcpServers: mergedSessionMcpServers } : {}),
      ...(botSystemPrompt ? { botSystemPrompt } : {}),
      sessionId,
      // Always derive working directory from the server-owned session row so
      // clients cannot escape or override a worktree-bound session's cwd.
      cwd: session.worktree_path ?? session.project_path ?? undefined,
      projectPath: session.project_path ?? undefined,
      // Chat shows replies while they are written; other runtime callers read finished messages.
      streamsText: true,
      // The conversation's later turns come through here too, so a runtime may
      // keep its engine process alive for them unless an internal caller opts out
      // (e.g. orchestrated worker runs).
      residentBetweenTurns: typeof extraRuntimeOptions.residentBetweenTurns === 'boolean'
        ? extraRuntimeOptions.residentBetweenTurns
        : true,
      ...(extraRuntimeOptions.suppressNotifications === true ? { suppressNotifications: true } : {}),
      ...(extraRuntimeOptions.botRunSource === 'im' || extraRuntimeOptions.readOnlySandbox === true
        ? { strictPermissionMode: true }
        : {}),
      ...(extraRuntimeOptions.readOnlySandbox === true ? { readOnlySandbox: true } : {}),
    };
    delete runtimeOptions.botRunSource;
    delete runtimeOptions.botRunToken;
    delete runtimeOptions.onBeforeEngineLaunch;
    delete runtimeOptions.interactiveVoice;
    delete runtimeOptions.onInteractiveVoiceLaunch;
    delete runtimeOptions.unattendedApprovalTimeoutMs;
    delete runtimeOptions.autoDenyPermissionRequests;
    delete runtimeOptions.onRunCreated;
    delete runtimeOptions.onOutboundEvent;
    delete runtimeOptions.permissionCeiling;
    delete runtimeOptions.allowSlashPassthrough;

    runtimeOptions.onUserInputPersisted = (persisted = true) => {
      runtimeReportedInputPersisted = Boolean(persisted);
    };

    if (typeof onInputAccepted === 'function') {
      runtimeOptions.onInputAccepted = () => {
        if (inputAccepted) return;
        inputAccepted = true;
        emitInteractiveVoiceUserPrompt();
        onInputAccepted();
      };
    }

    // `cwd || projectPath` is the directory Codex, Cursor and OpenCode pick.
    const missingDirectoryError = describeMissingWorkingDirectory(runtimeOptions.cwd || runtimeOptions.projectPath);
    if (missingDirectoryError) {
      console.warn('[Chat] Working directory is missing; not starting the provider', { sessionId, provider });
      emitRuntimeFailureFallback(run, { provider, sessionId, message: missingDirectoryError });
      if (runtimeOptions.suppressNotifications !== true) {
        notifyRunFailed({
          userId,
          provider,
          sessionId,
          sessionName: readSessionSummary(data.options) ?? session.custom_name,
          error: missingDirectoryError,
        });
      }
      return { started: true, error: missingDirectoryError };
    }

    // Take over manual interactive turns inside worker sessions so merge/cleanup
    // cannot race with an active manual correction.
    if ((ws !== null || extraRuntimeOptions.interactiveVoice === true) && executionSessionHook) {
      const requestedPermissionMode = typeof runtimeOptions.permissionMode === 'string'
        ? runtimeOptions.permissionMode
        : undefined;
      executionLease = await executionSessionHook(sessionId, command, requestedPermissionMode);
      if (executionLease?.cwd) runtimeOptions.cwd = executionLease.cwd;
      if (executionLease?.permissionMode) {
        delete runtimeOptions.toolsSettings;
        runtimeOptions.strictResume = true;
        runtimeOptions.residentBetweenTurns = false;
        runtimeOptions.permissionMode = executionLease.permissionMode;
        runtimeOptions.skipPermissions = executionLease.permissionMode === 'bypassPermissions';
      }
    }

    // Runs only now that the session is reserved, because an edit rewinds the
    // conversation here and a rewind for a run that was never admitted cannot
    // be taken back. Inside the try so a rewind that throws still releases the
    // run instead of leaving the session processing forever.
    await beforeRun?.(run);

    if (provider === 'codex' && extraRuntimeOptions.readOnlySandbox !== true) {
      const taskContinuationModule = await import('@/modules/task-continuations/index.js');
      if (taskContinuationModule.areTaskContinuationsEnabled()) {
      const ownerId = readTaskOwnerId(userId);
      if (ownerId !== null) {
        const permissionMode = typeof runtimeOptions.permissionMode === 'string'
          ? runtimeOptions.permissionMode
          : 'default';
        const executionPolicy = resolveCodexExecutionPolicy(permissionMode);
        if (executionPolicy.sandboxPolicy.type !== 'readOnly') {
          const capability = taskContinuationModule.createTaskRunCapability({
            userId: ownerId,
            sessionId,
            runId: randomUUID(),
            providerThreadId: session.provider_session_id,
            sessionProjectPath: path.resolve(session.project_path || runtimeOptions.cwd || process.cwd()),
            cwd: path.resolve(typeof runtimeOptions.cwd === 'string' ? runtimeOptions.cwd : process.cwd()),
            sandboxPolicy: executionPolicy.sandboxPolicy as { type: 'workspaceWrite' | 'dangerFullAccess'; networkAccess: boolean },
            approvalPolicy: executionPolicy.approvalPolicy,
          });
          taskRunToken = capability.token;
          revokeTaskCapability = taskContinuationModule.revokeTaskRunCapability;
          runtimeOptions.taskExecutionContext = { token: taskRunToken };
          const trustedLifecycle = readObjectRecord(runtimeOptions.taskContinuationLifecycle);
          const onEngineTurnStarted = typeof trustedLifecycle?.onEngineTurnStarted === 'function'
            ? trustedLifecycle.onEngineTurnStarted as (engineTurnId: string) => boolean
            : undefined;
          runtimeOptions.taskContinuationLifecycle = {
            onNativeThreadResolved: (providerThreadId: string) =>
              taskContinuationModule.setTaskRunProviderThreadId(taskRunToken!, providerThreadId),
            ...(onEngineTurnStarted ? { onEngineTurnStarted } : {}),
          };
        }
      }
      }
    }

    // Synchronous last-chance launch permit check right before engine takeover
    // (zero awaits between this check and `dependencies.runtime.run`).
    if (typeof extraRuntimeOptions.onBeforeEngineLaunch === 'function') {
      const launchCheck = (
        extraRuntimeOptions.onBeforeEngineLaunch as () => { allowed: true } | { allowed: false; reason?: string }
      )();
      if (!launchCheck.allowed) {
        launchRevoked = true;
        const reason = launchCheck.reason ?? 'The run was revoked before engine launch.';
        return { started: false, error: reason };
      }
    }

    if (session.project_path && isProjectForceDeleting(session.project_path)) {
      launchRevoked = true;
      return { started: false, error: 'The project is being permanently deleted.' };
    }

    const runtimePromise = dependencies.runtime.run(provider, command, runtimeOptions, run.writer);
    if (typeof extraRuntimeOptions.onInteractiveVoiceLaunch === 'function') {
      emitInteractiveVoiceUserPrompt();
      (extraRuntimeOptions.onInteractiveVoiceLaunch as () => void)();
    }
    runtimeOutcome = await runtimePromise;
  } catch (error) {
    failure = error instanceof Error ? error.message : String(error);
    const engineDeferred = error instanceof AppError && error.code === 'PROVIDER_INPUT_DEFERRED';
    // Only a dispatch with an input-acceptance callback (queued, scheduled)
    // can be put back for a retry; for those the deferral is expected and
    // silent so the owner can retry it.
    deferred = !inputAccepted && engineDeferred;
    // A queued or detached dispatch owns its own retry path, so a deferral
    // there is expected and silent. A frame from the composer has nobody to
    // retry it: the client already echoed the message and the user is waiting.
    const interactive = data.type === 'chat.send' || data.type === 'chat.edit-send';
    if (engineDeferred && interactive) {
      // The runtime refuses a send that needs a fresh process while background
      // work still runs. Say what blocked it instead of surfacing the engine's
      // handover wording.
      console.warn(`[Chat] Deferred interactive input for session ${sessionId}`, { type: data.type });
      emitRuntimeFailureFallback(run, {
        provider,
        sessionId,
        message: data.type === 'chat.edit-send'
          ? 'This message could not be edited while background work is still running. Wait for it to finish, or stop the background task, then try again.'
          : 'The engine could not take this message while background work is still running. Wait for it to finish, or stop the background task, then try again.',
      });
    } else if (!deferred) {
      console.error(`[Chat] Provider runtime "${provider}" failed`, { sessionId, error: failure });
      emitRuntimeFailureFallback(run, { provider, sessionId, message: failure });
    }
  } finally {
    clearPendingApprovalTimers();
    if (taskRunToken && revokeTaskCapability) {
      revokeTaskCapability(taskRunToken);
    }
    try {
      // Safety net: a runtime that crashed (or resolved) without emitting its
      // terminal `complete` would otherwise leave the session stuck in
      // "processing" forever on every connected client. Scoped to THIS run —
      // a queued message can start the session's next run before this promise
      // settles, and the session-keyed completeRun would kill that new run.
      // Settled BEFORE `releaseBotTurn` so post-compaction consolidation sees
      // `isSessionBusy(sessionId) === false`.
      chatRunRegistry.completeRunIfCurrent(
        run,
        deferred || launchRevoked ? { exitCode: 0, reason: 'engine_completed' } : { exitCode: 1, reason: 'dispatch_failed' },
      );
    } finally {
      const outcomeRecord = readObjectRecord(runtimeOutcome);
      const runAborted = run.endReason === 'client_abort'
        || run.endReason === 'superseded'
        || outcomeRecord?.terminalStatus === 'interrupted';
      const scheduledCompleted = run.endReason !== 'engine_failed'
        && outcomeRecord?.terminalStatus !== 'unknown'
        && (run.endReason === 'engine_completed' || outcomeRecord?.terminalStatus === 'completed');
      const successful = !failure
        && (extraRuntimeOptions.botRunSource !== 'scheduled' || scheduledCompleted)
        && !deferred
        && !launchRevoked
        && !runAborted
        && outcomeRecord?.success !== false
        && outcomeRecord?.terminalStatus !== 'failed';
      const hasPersistedProviderSession = Boolean(sessionsDb.getSessionById(sessionId)?.provider_session_id?.trim());
      userInputPersisted = !deferred
        && !launchRevoked
        && inputAccepted
        && hasPersistedProviderSession
        && (runtimeReportedInputPersisted || successful);
      releaseBotTurn?.({
        compacted: compactedInTurn && successful,
        successful,
        userInputPersisted,
      });
    }
    sessionsDb.touchSession(sessionId);
    if (executionLease) {
      const leaseToSettle = executionLease;
      executionLease = null;
      const hasRemainingWork = dependencies.runtime.hasBackgroundWork(sessionId)
        || (dependencies.runtime.hasSessionWork?.(sessionId) ?? false);
      const result = readObjectRecord(runtimeOutcome);
      const aborted = run.endReason === 'client_abort'
        || run.endReason === 'superseded'
        || result?.terminalStatus === 'interrupted';
      const succeeded = run.endReason === 'engine_completed' && result?.success !== false
        && result?.terminalStatus !== 'failed' && result?.terminalStatus !== 'unknown';
      void leaseToSettle.settle({
        stopped: !hasRemainingWork && !failure && run.endReason !== 'dispatch_failed' && result?.terminalStatus !== 'unknown',
        success: !failure && !aborted && succeeded,
        aborted,
        ...(failure ? { error: failure } : {}),
      }).catch((caught: unknown) => {
        console.error('[Chat] Failed to settle manual worker execution lease', { sessionId, caught });
      });
    }
  }

  if (!inputAccepted) {
    return { started: false, ...(deferred ? { busy: true } : {}), error: failure ?? 'The engine did not accept the input.' };
  }
  const outcome = readObjectRecord(runtimeOutcome);
  const terminalStatus = run.endReason === 'superseded' ? 'interrupted' : outcome?.terminalStatus;
  if (extraRuntimeOptions.taskContinuation && outcome?.busy === true && !outcome.engineTurnId) {
    return { started: false, busy: true, error: 'The engine is busy; the tool result has not been submitted.' };
  }
  return {
    started: true,
    error: failure,
    ...(typeof outcome?.engineTurnId === 'string' ? { engineTurnId: outcome.engineTurnId } : {}),
    ...(terminalStatus === 'completed' || terminalStatus === 'failed'
      || terminalStatus === 'interrupted' || terminalStatus === 'unknown'
      ? { terminalStatus }
      : {}),
    endReason: run.endReason,
    userInputPersisted,
  };
}

/**
 * Handles `chat.edit-send`: replaces an already-sent message and everything
 * after it with a new turn.
 *
 * Nothing is deleted. The provider resumes the conversation partway and
 * appends the replacement, so the abandoned attempt stays in the transcript
 * file and is simply no longer part of the live conversation — the same shape
 * Claude Code's rewind and Codex's fork-with-cut-point produce.
 */
async function handleChatEditSend(
  ws: WebSocket,
  userId: string | number | null,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const resolved = resolveSendTarget(ws, data, dependencies, 'chat.edit-send');
  if (!resolved) {
    return;
  }

  const { sessionId, session, provider } = resolved;
  const anchorId = typeof data.anchorId === 'string' ? data.anchorId.trim() : '';
  if (!anchorId) {
    sendProtocolError(ws, 'ANCHOR_REQUIRED', 'chat.edit-send requires the anchorId of the message being replaced.', sessionId);
    return;
  }

  let resumeThroughId: string | null;
  try {
    const anchor = await sessionsService.resolveEditAnchor(sessionId, anchorId);
    if (!anchor) {
      sendProtocolError(
        ws,
        'EDIT_NOT_SUPPORTED',
        `Provider "${provider}" cannot replace an already-sent message.`,
        sessionId
      );
      return;
    }
    if (!anchor.found) {
      sendProtocolError(ws, 'ANCHOR_NOT_FOUND', 'That message is no longer in the transcript.', sessionId);
      return;
    }
    resumeThroughId = anchor.resumeThroughId;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    sendProtocolError(ws, 'ANCHOR_LOOKUP_FAILED', `Could not read the transcript: ${message}`, sessionId);
    return;
  }

  // Providers split here on what their runtime can do. Claude resumes its
  // transcript partway, so the anchor rides along as a run option. Codex
  // cannot — a thread only grows — so the conversation is rewound on disk and
  // the run that follows is an ordinary resume of whatever the session then
  // points at. Which of the two applies is decided here; the rewind itself
  // waits until the run has actually been admitted.
  const rewinds = sessionsService.providerRewindsForEdit(sessionId);

  await dispatchRun(
    ws,
    userId,
    sessionId,
    session,
    data,
    dependencies,
    // `null` is meaningful: the edited turn was the first prompt, so the
    // conversation starts over instead of resuming.
    rewinds
      ? {}
      : { resumeAnchorId: resumeThroughId ?? undefined, resumeFromScratch: resumeThroughId === null },
    async (run) => {
      // Emitted through the run's writer so it is sequenced and replayed like
      // any other event — a second tab watching this session has to truncate
      // too.
      //
      // Before the rewind, not after it. A rewind that has to branch spawns a
      // process and waits on a JSON-RPC round trip, and holding the frame
      // until that came back left the message the user had just edited away
      // sitting on screen for about a second — the very flicker this feature
      // exists to avoid. Announcing first is safe because a rewind that fails
      // still ends the run, and the terminal `complete` makes every client
      // re-read the transcript, which puts back anything that turned out not
      // to have been replaced after all.
      run.writer.send({
        kind: 'history_truncated',
        provider,
        sessionId,
        anchorId,
      });

      if (rewinds) {
        try {
          await sessionsService.rewindSessionForEdit(sessionId, resumeThroughId);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          sendProtocolError(ws, 'EDIT_REWIND_FAILED', `Could not rewind the conversation: ${message}`, sessionId);
          // Ends the run before the provider is asked to continue a
          // conversation that was not rewound after all.
          throw error;
        }
      }
    },
  );
}

/**
 * Handles `chat.abort`: cancels a foreground run or a held background reply.
 * Only foreground runs need a terminal `complete`; held runtimes clear their
 * background state through the existing status stream on release.
 */
async function handleChatAbort(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.abort requires a sessionId.');
    return;
  }

  const run = chatRunRegistry.getRun(sessionId);
  const session = run?.status === 'running' ? null : sessionsDb.getSessionById(sessionId);
  if (isRetiredProvider(run?.provider) || isRetiredProvider(session?.provider)) {
    sendProtocolError(ws, 'PROVIDER_RETIRED', PROVIDER_RETIRED_MESSAGE, sessionId);
    return;
  }
  if (!run || run.status !== 'running') {
    // A turn's complete does not end the held process that relays background
    // results. There is no task id during that reply, so stop the runtime.
    if (session && dependencies.runtime.hasBackgroundWork(sessionId)) {
      const success = await dependencies.runtime.abort(session.provider as LLMProvider, sessionId);
      if (!success) {
        sendProtocolError(ws, 'ABORT_FAILED', `Could not stop background work for session "${sessionId}".`, sessionId);
      }
      return;
    }
    sendProtocolError(ws, 'NO_ACTIVE_RUN', `Session "${sessionId}" has no active run.`, sessionId);
    return;
  }

  console.log(
    `[ChatWebSocket] chat.abort received for session ${sessionId} (${run.provider}), `
    + `run started ${Date.now() - run.startedAt}ms ago`,
  );
  const success = await dependencies.runtime.abort(run.provider, sessionId);
  if (!success) {
    sendProtocolError(ws, 'ABORT_FAILED', `Could not stop the active run for session "${sessionId}".`, sessionId);
    return;
  }

  chatRunRegistry.completeRunIfCurrent(run, {
    exitCode: 0,
    aborted: true,
    reason: 'client_abort',
  });
}

/**
 * Handles `chat.stop-task`: stops one background task of a session — an
 * agent, a workflow or a backgrounded command that is still going after its
 * turn ended. Unlike `chat.abort` there is no run to consult: the task lives
 * in the provider's held process, which is the only thing that can stop it.
 * The provider then reports the task as stopped on the session's stream, so
 * nothing is echoed back here on success.
 */
async function handleChatStopTask(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): Promise<void> {
  const sessionId = readRequiredSessionId(data);
  if (!sessionId) {
    sendProtocolError(ws, 'SESSION_ID_REQUIRED', 'chat.stop-task requires a sessionId.');
    return;
  }

  const taskId = typeof data.taskId === 'string' ? data.taskId.trim() : '';
  if (!taskId) {
    sendProtocolError(ws, 'TASK_ID_REQUIRED', 'chat.stop-task requires a taskId.', sessionId);
    return;
  }

  const session = sessionsDb.getSessionById(sessionId);
  if (!session) {
    sendProtocolError(ws, 'SESSION_NOT_FOUND', `Session "${sessionId}" was not found.`, sessionId);
    return;
  }

  if (isRetiredProvider(session.provider)) {
    sendProtocolError(ws, 'PROVIDER_RETIRED', PROVIDER_RETIRED_MESSAGE, sessionId);
    return;
  }
  const stopped = await dependencies.runtime.stopBackgroundTask(
    session.provider as LLMProvider,
    sessionId,
    taskId,
  );
  if (!stopped) {
    sendProtocolError(
      ws,
      'NO_SUCH_TASK',
      `Session "${sessionId}" has no running background task "${taskId}".`,
      sessionId,
    );
  }
}

/** Whether the session's provider holds a new message back while background work runs; true when unknown. */
function readBackgroundWorkQueuesInput(sessionId: string, dependencies: ChatWebSocketDependencies): boolean {
  const provider = sessionsDb.getSessionById(sessionId)?.provider;
  if (!provider || isRetiredProvider(provider) || !dependencies.runtime.backgroundWorkQueuesInput) {
    return true;
  }
  return dependencies.runtime.backgroundWorkQueuesInput(provider as LLMProvider, sessionId);
}

/**
 * Handles `chat.subscribe`: for each requested session, reports whether a run
 * is processing, re-attaches the live stream to this socket, replays missed
 * events (seq > lastSeq), and includes pending permission requests.
 *
 * This single message replaces the old `check-session-status`,
 * `get-pending-permissions`, and Claude-only writer reconnect flows.
 */
function handleChatSubscribe(
  ws: WebSocket,
  data: AnyRecord,
  dependencies: ChatWebSocketDependencies
): void {
  const targets = Array.isArray(data.sessions) ? data.sessions : [];

  for (const target of targets) {
    if (!target || typeof target !== 'object') {
      continue;
    }

    const sessionId = typeof (target as AnyRecord).sessionId === 'string'
      ? ((target as AnyRecord).sessionId as string).trim()
      : '';
    if (!sessionId) {
      continue;
    }

    const lastSeqRaw = (target as AnyRecord).lastSeq;
    const epoch = (target as AnyRecord).streamEpoch;
    if ((lastSeqRaw !== undefined && !isValidReplaySeq(lastSeqRaw, true))
      || ('streamEpoch' in target && !isValidStreamEpoch(epoch))) {
      sendProtocolError(ws, 'INVALID_SUBSCRIPTION', 'Invalid replay cursor.', sessionId);
      continue;
    }
    const lastSeq = lastSeqRaw ?? 0;

    const isProcessing = chatRunRegistry.isProcessing(sessionId);

    // Future live events for this run should land on the socket that asked —
    // this is what makes mid-stream page refreshes work for all providers.
    // A session whose turn ended but whose background work is still going
    // keeps producing events through the same writer (task progress, the
    // turn the CLI pushes when a task reports), so a tab opened during that
    // work attaches too; the registry keeps the run while the work lasts.
    // The socket joins the session's audience whenever there is one: a
    // resident engine can report after its run is over, and that report
    // travels on the session's channel. The run itself only keeps the socket
    // while it is running or while its session still has background work.
    chatRunRegistry.attachConnection(sessionId, ws, {
      includeRun: isProcessing || dependencies.runtime.hasBackgroundWork(sessionId),
    });

    // Pending approvals are tracked under the app session id inside the
    // Claude runtime, so they can be looked up directly.
    const pendingPermissions = dependencies.runtime.getPendingApprovalsForSession(sessionId);
    const approvalNoteStatuses = dependencies.runtime.getApprovalNoteStatusesForSession?.(sessionId) || [];
    const backgroundTasks = dependencies.runtime.getBackgroundTasksForSession?.(sessionId) || [];

    // `lastSeq` is the session's authoritative watermark (clients realign to
    // it); `stale` tells the client its `lastSeq` predates the replay buffer
    // and it must refresh history over REST instead of trusting the replay.
    // A new page loads completed turns through paginated REST history. Replaying
    // the entire session would resurrect rows outside that page at its tail.
    // Existing cursors still catch up across turns, including transient output.
    const activeRun = isProcessing ? chatRunRegistry.getRun(sessionId) : undefined;
    const replayAfterSeq = (target as AnyRecord).replayScope === 'current_run'
      && epoch === undefined && lastSeq === 0 && isProcessing
      ? activeRun?.replayAfterSeq
      : undefined;
    let replay = chatRunRegistry.replayEvents(sessionId, replayAfterSeq ?? lastSeq);
    const changedEpoch = epoch !== undefined && epoch !== replay.streamEpoch;
    if (changedEpoch) replay = chatRunRegistry.replayEvents(sessionId, 0);

    sendJson(ws, {
      kind: 'chat_subscribed',
      sessionId,
      isProcessing,
      lastSeq: replay.lastSeq,
      streamEpoch: replay.streamEpoch,
      replayFromSeq: isProcessing ? Math.max(replay.replayFromSeq, (replayAfterSeq ?? 0) + 1) : replay.lastSeq + 1,
      ...(replayAfterSeq !== undefined ? { replayAfterSeq } : {}),
      ...(activeRun ? {
        activeRunId: activeRun.runId,
        ...(activeRun.baseRowId !== undefined ? { activeRunBaseRowId: activeRun.baseRowId } : {}),
        replayCompleteForCurrentRun: activeRun.channel.lastDroppedSeq <= activeRun.replayAfterSeq,
      } : {}),
      stale: changedEpoch || replay.stale || (!isProcessing && lastSeq < replay.lastSeq),
      pendingPermissions,
      ...(approvalNoteStatuses.length > 0 ? { approvalNoteStatuses } : {}),
      backgroundTasks,
      backgroundWorkPending: dependencies.runtime.isBackgroundWorkPending(sessionId),
      backgroundCanInterrupt: dependencies.runtime.canInterruptBackgroundWork?.(sessionId) ?? true,
      backgroundWorkQueuesInput: readBackgroundWorkQueuesInput(sessionId, dependencies),
      timestamp: new Date().toISOString(),
    });

    // Replay only for RUNNING runs, strictly after the ack. Completed runs
    // are fully persisted to the provider transcript and served over REST —
    // replaying them (e.g. after a page reload where the client's lastSeq is
    // 0) would duplicate messages the history fetch already returned.
    if (isProcessing) {
      for (const event of replay.events) {
        sendJson(ws, event);
      }
    }
  }
}

/**
 * Handles `chat.permission-response`: forwards a tool-approval decision to the
 * pending approval resolver (Claude is the only provider with interactive
 * approvals today, but the message is intentionally provider-neutral).
 */
function handlePermissionResponse(data: AnyRecord, dependencies: ChatWebSocketDependencies): void {
  if (typeof data.requestId !== 'string' || data.requestId.length === 0) {
    return;
  }

  dependencies.runtime.resolveToolApproval(data.requestId, {
    allow: Boolean(data.allow),
    updatedInput: data.updatedInput,
    message: typeof data.message === 'string' ? data.message : undefined,
    rememberEntry: data.rememberEntry,
  });
}

/**
 * Handles authenticated chat websocket messages used by the main chat panel.
 *
 * Inbound protocol (client to server):
 * - `chat.send`                { sessionId, content, options? }
 * - `chat.abort`               { sessionId }
 * - `chat.stop-task`           { sessionId, taskId }
 * - `chat.subscribe`           { sessions: [{ sessionId, lastSeq? }] }
 * - `chat.permission-response` { requestId, allow, updatedInput?, message?, rememberEntry? }
 *
 * Outbound protocol (server to client): every frame is `kind`-based — either
 * a provider `NormalizedMessage` (with `seq`) or a gateway event
 * (`chat_subscribed`, `session_upserted`, `loading_progress`,
 * `protocol_error`).
 */
/**
 * Runs a turn for a session with no client attached.
 *
 * Used by scheduled messages, which fire from a timer: there is no socket to
 * report errors to and no audience to stream to. The run is registered exactly
 * like an interactive one, so anyone who opens the session while it is going
 * subscribes and replays it from the start, and the session shows as busy
 * everywhere in the meantime.
 *
 * Resolves when the provider run settles. Returns false when the session has
 * gone away or is busy without `interruptActiveRun`, which the caller reports
 * on the schedule.
 */
export async function runDetachedChatTurn(
  input: {
    sessionId: string;
    userId: string | number | null;
    content: string;
    options?: AnyRecord;
    /**
     * Aborts a run already in progress instead of refusing to start. A
     * scheduled message sets this: the user picked the time knowing it might
     * land mid-run, so the timer outranks whatever is running.
     */
    interruptActiveRun?: boolean;
    /** 可信的原子领取回调，在运行时提交输入前核对排队消息是否仍有效。 */
    onBeforeInputAccepted?: () => boolean;
    /** 支持输入确认时在 SDK 消费后调用，否则在登记运行后调用。 */
    onRunStarted?: () => void;
    /** Defaults to true; orchestrated workers pass false to avoid occupying idle resident pools. */
    residentBetweenTurns?: boolean;
    /** Suppresses routine run stopped/failed notifications while never suppressing permission requests. */
    suppressNotifications?: boolean;
    /** Entry channel for Bot single-flight tracking and wakeup context assembly. */
    botRunSource?: BotRunSource;
    /** Server-only session-scoped dynamic MCP servers, never accepted from client options. */
    sessionMcpServers?: SessionDynamicMcpServer[];
    /** Pre-acquired per-Bot single-flight token when the caller (e.g. scheduled dispatcher) owns the lease. */
    botRunToken?: string;
    /** Explicit remote permission ceiling for IM turns (never trusts stored Web session mode). */
    permissionCeiling?: string;
    /** Allows validated IM slash commands / Skills to bypass Bot Context envelope wrapping. */
    allowSlashPassthrough?: boolean;
    /** Invoked synchronously once `chatRunRegistry.startRun` assigns a `runId`, before engine launch. */
    onRunCreated?: (info: { runId: string; appSessionId: string }) => void;
    /** Invoked synchronously with every normalized outbound event emitted during this run. */
    onOutboundEvent?: (message: NormalizedMessage) => void;
    /** Synchronous last-chance permit check executed immediately before `runtime.run`. */
    onBeforeEngineLaunch?: () => { allowed: true } | { allowed: false; reason?: string };
    /**
     * Optional deadline (ms) for unanswered permission/question cards raised
     * during an unattended turn. When exceeded, the gateway auto-denies via
     * `resolveToolApproval` so the turn settles and releases session/Bot locks.
     */
    unattendedApprovalTimeoutMs?: number;
    /** Server-only flag requesting OS-level read-only sandbox (e.g. Codex autonomous agenda checks). */
    readOnlySandbox?: boolean;
    /** Server-only flag immediately denying any interactive/mutating permission request. */
    autoDenyPermissionRequests?: boolean;
    taskContinuation?: AnyRecord;
    onEngineTurnStarted?: (engineTurnId: string) => boolean;
    taskContinuationTarget?: {
      providerThreadId: string;
      sessionProjectPath: string;
      workingDirectory: string;
      sandboxPolicyType: 'workspaceWrite' | 'dangerFullAccess';
      networkAccess: boolean;
      approvalPolicy: 'never' | 'on-request';
    };
  },
  dependencies: ChatWebSocketDependencies,
): Promise<{
  started: boolean;
  busy?: boolean;
  error: string | null;
  engineTurnId?: string;
  terminalStatus?: 'completed' | 'failed' | 'interrupted' | 'unknown';
  endReason?: RunOutcomeReason | null;
  userInputPersisted?: boolean;
}> {
  const session = sessionsDb.getSessionById(input.sessionId);
  if (!session) {
    return { started: false, error: 'The session no longer exists.' };
  }

  const taskTarget = input.taskContinuationTarget;
  if (taskTarget && (session.provider !== 'codex'
    || session.isArchived
    || session.provider_session_id !== taskTarget.providerThreadId
    || !session.project_path
    || path.resolve(session.project_path) !== path.resolve(taskTarget.sessionProjectPath))) {
    return { started: false, error: 'The original conversation is archived or its thread/workspace has changed.' };
  }

  const provider = session.provider as LLMProvider;
  if (isRetiredProvider(provider)) {
    return { started: false, error: PROVIDER_RETIRED_MESSAGE };
  }
  if (!dependencies.runtime.hasRuntime(provider)) {
    return { started: false, error: `Provider "${provider}" is not available.` };
  }

  if (input.taskContinuation && dependencies.runtime.hasSessionWork?.(input.sessionId)) {
    return { started: false, busy: true, error: 'The conversation still has engine work; task delivery will wait.' };
  }

  const activeRun = chatRunRegistry.getRun(input.sessionId);
  if (activeRun && activeRun.status === 'running') {
    if (!input.interruptActiveRun) {
      return { started: false, busy: true, error: 'A run was already in progress for this session.' };
    }
    // Same shape as `chat.abort`: cancel the provider run and emit the
    // terminal `complete` on its behalf, so every watching client sees the
    // interrupted run end before this turn's stream begins. The interrupted
    // run's own dispatch settles later through completeRunIfCurrent, which is
    // scoped to that run and cannot touch the one started here.
    const aborted = await dependencies.runtime.abort(activeRun.provider, input.sessionId);
    chatRunRegistry.completeRun(input.sessionId, {
      exitCode: aborted ? 0 : 1,
      aborted: true,
      reason: 'superseded',
    });
  }

  const waitForInputAcceptance = dependencies.runtime.supportsInputAcceptance?.(provider) === true;
  return dispatchRun(
    null,
    input.userId,
    input.sessionId,
    session,
    { sessionId: input.sessionId, content: input.content, options: input.options ?? {} },
    dependencies,
    {
      ...(waitForInputAcceptance ? {
        onBeforeInputAccepted: input.onBeforeInputAccepted,
        onInputAccepted: () => input.onRunStarted?.(),
      } : {}),
      ...(input.taskContinuation ? { taskContinuation: input.taskContinuation } : {}),
      ...(taskTarget ? { taskContinuationTarget: taskTarget } : {}),
      ...(input.onEngineTurnStarted ? {
        taskContinuationLifecycle: { onEngineTurnStarted: input.onEngineTurnStarted },
      } : {}),
      ...(typeof input.residentBetweenTurns === 'boolean' ? { residentBetweenTurns: input.residentBetweenTurns } : {}),
      ...(input.suppressNotifications === true ? { suppressNotifications: true } : {}),
      ...(input.botRunSource ? { botRunSource: input.botRunSource } : {}),
      ...(input.sessionMcpServers?.length ? { sessionMcpServers: input.sessionMcpServers } : {}),
      ...(input.botRunToken ? { botRunToken: input.botRunToken } : {}),
      ...(input.permissionCeiling ? { permissionCeiling: input.permissionCeiling } : {}),
      ...(input.allowSlashPassthrough === true ? { allowSlashPassthrough: true } : {}),
      ...(input.onRunCreated ? { onRunCreated: input.onRunCreated } : {}),
      ...(input.onOutboundEvent ? { onOutboundEvent: input.onOutboundEvent } : {}),
      ...(input.onBeforeEngineLaunch ? { onBeforeEngineLaunch: input.onBeforeEngineLaunch } : {}),
      ...(typeof input.unattendedApprovalTimeoutMs === 'number'
        ? { unattendedApprovalTimeoutMs: input.unattendedApprovalTimeoutMs }
        : {}),
      ...(input.readOnlySandbox === true ? { readOnlySandbox: true } : {}),
      ...(input.autoDenyPermissionRequests === true ? { autoDenyPermissionRequests: true } : {}),
    },
    !waitForInputAcceptance && input.onRunStarted ? () => input.onRunStarted?.() : undefined,
  );
}

/**
 * Aborts an active detached chat turn (e.g. triggered by IM `/stop` or phase-aware
 * message replacement) through the gateway so `chatRunRegistry` settles with
 * `client_abort` (default) or `superseded` and never terminates an unrelated run
 * started by another channel (such as the Web composer).
 *
 * Consumers: `server/modules/im-channels/` via `server/modules/websocket/index.ts`.
 */
export async function abortDetachedChatTurn(
  input: {
    sessionId: string;
    expectedRunId?: string;
    reason?: 'client_abort' | 'superseded';
  },
  dependencies: ChatWebSocketDependencies,
): Promise<{
  aborted: boolean;
  reason?: 'no_active_run' | 'run_id_mismatch' | 'abort_failed';
}> {
  const run = chatRunRegistry.getRun(input.sessionId);
  if (!run || run.status !== 'running') {
    return { aborted: false, reason: 'no_active_run' };
  }
  if (input.expectedRunId && run.runId !== input.expectedRunId) {
    return { aborted: false, reason: 'run_id_mismatch' };
  }

  const success = await dependencies.runtime.abort(run.provider, input.sessionId);
  if (!success) {
    return { aborted: false, reason: 'abort_failed' };
  }

  chatRunRegistry.completeRunIfCurrent(run, {
    exitCode: 0,
    aborted: true,
    reason: input.reason ?? 'client_abort',
  });
  return { aborted: true };
}

export function handleChatConnection(
  ws: WebSocket,
  request: AuthenticatedWebSocketRequest,
  dependencies: ChatWebSocketDependencies
): void {
  console.log('[INFO] Chat WebSocket connected');
  connectedClients.add(ws);

  const userId = readRequestUserId(request);

  ws.on('message', async (rawMessage) => {
    let data: AnyRecord | undefined;
    try {
      const parsed = parseIncomingJsonObject(rawMessage);
      if (!parsed) {
        throw new Error('Invalid websocket payload');
      }

      data = parsed as AnyRecord;
      const messageType = typeof data.type === 'string' ? data.type : '';

      switch (messageType) {
        case 'chat.edit-send':
          await handleChatEditSend(ws, userId, data, dependencies);
          return;
        case 'chat.steer':
          await handleChatSteer(ws, data, dependencies);
          return;
        case 'chat.side_question':
          handleChatSideQuestion(ws, data, dependencies);
          return;
        case 'chat.send':
          await handleChatSend(ws, userId, data, dependencies);
          return;
        case 'chat.abort':
          await handleChatAbort(ws, data, dependencies);
          return;
        case 'chat.stop-task':
          await handleChatStopTask(ws, data, dependencies);
          return;
        case 'chat.subscribe':
          handleChatSubscribe(ws, data, dependencies);
          return;
        case 'chat.permission-response':
          handlePermissionResponse(data, dependencies);
          return;
        default:
          sendProtocolError(ws, 'UNKNOWN_MESSAGE_TYPE', `Unknown message type "${messageType}".`);
          return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.error('[ERROR] Chat WebSocket error:', message);
      // Stop failures belong to an existing session and do not finish its run.
      // Preserve the request kind so clients show the error without dropping
      // live activity or releasing queued messages.
      const code = data?.type === 'chat.stop-task' ? 'TASK_STOP_FAILED'
        : data?.type === 'chat.abort' ? 'ABORT_FAILED' : 'INTERNAL_ERROR';
      sendProtocolError(ws, code, message, data ? readRequiredSessionId(data) ?? undefined : undefined);
    }
  });

  ws.on('close', () => {
    console.log('[INFO] Chat client disconnected');
    connectedClients.delete(ws);
  });
}
