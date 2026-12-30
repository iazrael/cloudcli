export type { ActiveLLMProvider } from '../../shared/protocol/chatEvents.js';
import type { IncomingMessage } from 'node:http';
import type { Readable } from 'node:stream';

import type { PathExistenceRequest, PathExistenceResult } from '../../shared/protocol/pathExistence.js';
import type { SignedMediaSource } from '../../shared/protocol/signedMedia.js';
import type { BotCoordinatorProvider, McpScope, McpTransport } from '../../shared/protocol/capabilities.js';
import type {
  ProviderQuotaBucket as QuotaBucketShape,
  ProviderQuotaData as QuotaDataShape,
  ProviderQuotaGroup as QuotaGroupShape } from '../../shared/protocol/quota.js';
// The wire contract lives in `shared/protocol/chatEvents.ts` so the client
// cannot declare a second, drifting copy of it. Imported as well as re-exported
// because the declarations below refer to these types by name.
import type {
  ActiveBackgroundTask,
  AnsweredQuestion,
  ApprovalNoteStatus,
  AsyncQuestion,
  BackgroundTaskSummary,
  BotContextBadge,
  CompactionInfo,
  GatewayEventKind,
  LLMProvider,
  MemoryCitation,
  MessageKind,
  NormalizedMessage,
  PermissionDecisionReceipt,
  PermissionNoteDeliveryStage,
  PermissionNoteTiming,
  ServerEventKind,
  SessionForkAncestor,
  ScheduledJobsChangedEvent,
  SessionRemovedEvent,
  SessionUpsertedEvent,
  SessionUpsertedProject,
  SideQuestion,
  SideQuestionEvent,
  SubagentActivity,
  SubagentInfo,
  TaskUsage,
  WorkflowAgentActivity,
  WorkflowAgentInfo,
  WorkflowAgentProgress,
  WorkflowInfo } from '../../shared/protocol/chatEvents.js';

//----------------- HTTP RESPONSE SHAPES ------------
/**
 * Canonical success envelope used by backend APIs that return a structured payload.
 *
 * Use this for route handlers that need a stable `success/data` shape so frontend
 * consumers can parse responses consistently across endpoints.
 */
export type ApiSuccessShape<TData = unknown> = {
  success: true;
  data: TData;
};

/**
 * Generic plain-object record used when parsing loosely typed JSON payloads.
 *
 * Use this only after runtime shape checks, not as a replacement for validated
 * domain models.
 */
export type AnyRecord = Record<string, any>;

// ---------------------------
//----------------- WEBSOCKET TRANSPORT TYPES ------------
/**
 * Minimal websocket client contract used by backend broadcaster services.
 *
 * Any transport object added to `connectedClients` must implement these two
 * members so shared services can safely send JSON strings and check whether the
 * socket is still open before broadcasting.
 */
export type RealtimeClientConnection = {
  readyState: number;
  send(data: string): void;
};

/**
 * Authenticated user payload attached to websocket upgrade requests.
 *
 * Platform and OSS auth flows currently use either `id` or `userId`; both are
 * represented here so websocket handlers can resolve a stable writer user id.
 */
export type AuthenticatedWebSocketUser = {
  id?: string | number;
  userId?: string | number;
  username?: string;
  [key: string]: unknown;
};

/**
 * HTTP upgrade request shape after websocket authentication succeeds.
 *
 * `verifyClient` populates `request.user` with the authenticated payload, and
 * downstream websocket handlers rely on this extended request type.
 */
export type AuthenticatedWebSocketRequest = IncomingMessage & {
  user?: AuthenticatedWebSocketUser;
};

// ---------------------------
//----------------- PROVIDER MESSAGE MODEL ------------

export type {
  ActiveBackgroundTask,
  AnsweredQuestion,
  ApprovalNoteStatus,
  AsyncQuestion,
  BackgroundTaskSummary,
  BotContextBadge,
  CompactionInfo,
  GatewayEventKind,
  LLMProvider,
  MemoryCitation,
  MessageKind,
  NormalizedMessage,
  PermissionDecisionReceipt,
  PermissionNoteDeliveryStage,
  PermissionNoteTiming,
  ServerEventKind,
  SessionForkAncestor,
  ScheduledJobsChangedEvent,
  SessionRemovedEvent,
  SessionUpsertedEvent,
  SessionUpsertedProject,
  SideQuestion,
  SideQuestionEvent,
  SubagentActivity,
  SubagentInfo,
  TaskUsage,
  WorkflowAgentActivity,
  WorkflowAgentInfo,
  WorkflowAgentProgress,
  WorkflowInfo,
};


/**
 * One session's outstanding background work, the unit a runtime's
 * `listBackgroundWork()` returns and the background-work registry lists:
 * `sessionId` is the app session id, `tasks` what it still waits on.
 */
export type SessionBackgroundWork = {
  sessionId: string;
  tasks: BackgroundTaskSummary[];
  /**
   * When the work the entry stands for began, for an entry with no task to
   * date it: a report turn the engine runs on its own. The running-sessions
   * poll otherwise dates the entry by its earliest task.
   */
  startedAt?: number;
};

export type {
  BotCoordinatorProvider,
  McpScope,
  McpTransport,
  ProviderCapabilities,
  ProviderMcpCapabilities } from '../../shared/protocol/capabilities.js';

export type {
  ProviderQuotaBucket,
  ProviderQuotaData,
  ProviderQuotaGroup,
  ProviderQuotaGroupPartitioning,
  ProviderQuotaResetConsumeInput,
  ProviderQuotaResetConsumeResult,
  ProviderQuotaResetCredit,
  ProviderQuotaResetCredits } from '../../shared/protocol/quota.js';

/** Backwards-compatible aliases for Antigravity-specific callers */
export type AntigravityQuotaBucket = QuotaBucketShape;
export type AntigravityQuotaGroup = QuotaGroupShape;
export type AntigravityQuotaData = QuotaDataShape;

// ---------------------------
//----------------- PROVIDER SESSION TOKEN USAGE TYPES ------------
/**
 * Whole-session token spend for one provider session.
 *
 * Every engine counts the same way: `inputTokens` includes cache hits and
 * `used` is their sum with `outputTokens`. Shape shared by the provider
 * adapters, the live `token_budget` status frames and the `/cost` command.
 */
export type ProviderCumulativeTokenUsage = {
  used: number;
  inputTokens: number;
  outputTokens: number;
};

/**
 * Latest token-usage snapshot for one provider session, as served by
 * `GET /providers/sessions/:sessionId/token-usage`.
 *
 * Each provider sessions facet produces this shape from its own native
 * storage. `used`, `inputTokens`, `outputTokens` and `breakdown` describe the
 * context window's current occupancy — the prompt plus output of the newest
 * request, which is what the composer's counter shows. `cumulative` is the
 * session's whole spend and is what the `/cost` detail reports as the total;
 * summing per-turn context readings would count the same cached prefix once
 * per turn, so the two numbers must never be confused. `total` carries the
 * context window when the provider knows it, and `unsupported: true` marks
 * providers that cannot report usage at all (callers surface `message`
 * instead of the counters).
 */
export type ProviderTokenUsageResult = {
  used: number;
  total?: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheCreationTokens?: number;
  cacheTokens?: number;
  cumulative?: ProviderCumulativeTokenUsage;
  breakdown: {
    input: number;
    output: number;
  };
  unsupported?: boolean;
  message?: string;
};

/**
 * Session identity handed to `IProviderSessions.getTokenUsage`.
 *
 * Carries exactly what the app session row knows about a provider-native
 * session; every provider-specific storage detail stays inside the provider
 * adapter.
 */
export type ProviderSessionUsageInput = {
  /** App-facing session id; error messages address this id. */
  appSessionId: string;
  /** Provider-native session id (the app row's `provider_session_id`). */
  nativeSessionId: string;
  /** Indexed transcript path recorded on the app session row, when present. */
  jsonlPath: string | null;
  /** Workspace path recorded on the app session row, when present. */
  projectPath: string | null;
};

/**
 * Declares where one provider's session artifacts live on disk and which of
 * them should trigger synchronization.
 *
 * Consumed by the sessions watcher (which roots to watch, which file events
 * route to `IProviderSessionSynchronizer.synchronizeFile`) and reused by the
 * synchronizers themselves, so each provider states its artifact layout in
 * exactly one place. `rootPath` is watched recursively.
 */
export type ProviderSessionWatchTarget = {
  /** Directory holding this provider's session artifacts. */
  rootPath: string;
  /**
   * Additional directories holding the same artifacts under another data
   * root (antigravity's managed ACP directory), watched with the same file
   * filter; empty by default.
   */
  extraRootPaths?: string[];
  /**
   * How many directory levels below each root the watcher descends; 6 when
   * omitted. The watcher polls (stats every entry it tracks on each tick), so
   * a provider whose artifacts sit directly in the root must declare 0:
   * OpenCode's data directory holds tens of thousands of unrelated snapshot
   * and storage files next to `opencode.db`, and polling them all kept the
   * libuv threadpool saturated while the server sat idle.
   */
  depth?: number;
  /** Returns true when a file event under any root should trigger a sync. */
  isTargetFile(filePath: string): boolean;
};

/**
 * Lifecycle facts produced while synchronizing one provider artifact file.
 *
 * `updatedSessionId` is the CloudCLI app session id upserted from the watched
 * file; it is null when that file has no indexable top-level session.
 * `removedSessionIds` contains CloudCLI app session ids that transitioned to
 * archived during the same operation. Consumers must treat both collections as
 * idempotent deltas: a watcher can receive duplicate filesystem events, and
 * only the synchronizer can authoritatively determine an active-to-archived
 * transition.
 */
export type ProviderSessionFileSynchronizationDelta = {
  updatedSessionId: string | null;
  removedSessionIds: string[];
};

/**
 * One selectable model row in a provider model catalog.
 */
export type ProviderModelOption = {
  value: string;
  label: string;
  group?: string;
  description?: string;
  /** Stable SQLite row id used only by model-management actions. */
  recordId?: number;
  /** True for user-created rows; false for immutable CloudCLI defaults. */
  isCustom?: boolean;
  effort?: {
    default?: string;
    values: {
      value: string;
      description?: string;
    }[];
  };
};

/**
 * Provider model catalog returned by `GET /api/providers/:provider/models`.
 */
export type ProviderModelsDefinition = {
  OPTIONS: ProviderModelOption[];
  DEFAULT: string;
  /**
   * Reasoning-effort levels a custom entry of this catalog may declare, weakest
   * first; empty for providers without effort support. The Providers service
   * sets it on merged catalogs from the capability matrix, so the model
   * library offers the same levels on every machine. Adapter catalogs omit it.
   */
  EFFORT_LEVELS?: string[];
  /**
   * The user's "use only my models" flag for this provider, set by the
   * Providers service on merged catalogs. While it is true and at least one
   * custom model exists, `OPTIONS` holds only custom models and `DEFAULT` is
   * the first of them; with no custom models the built-ins are listed anyway.
   * Adapter catalogs omit it.
   */
  CUSTOM_MODELS_ONLY?: boolean;
};

/**
 * One persisted custom-model row in the provider model library.
 *
 * Provider modules use this shape at the database boundary. Predefined models
 * never use this type because they remain source-controlled in provider
 * adapters. `modelId` is sent to the provider runtime, while `model` is the
 * user-supplied display name shown in pickers.
 */
export type CustomProviderModelRecord = {
  recordId: number;
  provider: LLMProvider;
  modelId: string;
  model: string;
  sortOrder: number;
  /** NULL for rows that never declared effort levels, including pre-existing rows. */
  effort: CustomProviderModelEffort | null;
};

/**
 * Reasoning-effort levels a user declared for one custom model.
 *
 * `values` holds unique, non-empty level ids drawn from the levels the
 * provider's predefined models declare, and is never empty (an empty
 * declaration is stored as NULL). `default`, when present, is one of `values`
 * and documents the level the provider applies when the composer sends
 * `Default`, mirroring `ProviderModelOption['effort'].default`.
 */
export type CustomProviderModelEffort = {
  values: string[];
  default?: string;
};

/**
 * User-editable values accepted when creating or changing a custom model.
 *
 * `id` must be the exact provider-facing model identifier and cannot contain
 * whitespace. `model` is a concise display name. The provider is supplied by
 * the route path so a row can never be moved across providers accidentally.
 */
export type CustomProviderModelInput = {
  id: string;
  model: string;
  /**
   * Optional reasoning-effort declaration. `undefined` leaves stored metadata
   * untouched on update (and stores none on create) so clients that predate
   * effort metadata keep working; `null` clears it.
   */
  effort?: CustomProviderModelEffort | null;
};

// ---------------------------
//----------------- PROVIDER ACTIVE MODEL TYPES ------------
/**
 * Provider-neutral result for the model that is actively driving a session or
 * provider runtime at the time of lookup.
 *
 * `model` must always be populated. Provider adapters should use the
 * provider-specific lookup method requested by the caller, and only fall back
 * to the provider catalog `DEFAULT` value when the active model cannot be read.
 *
 * `effort` carries the reasoning effort the provider itself recorded for the
 * session, when its session state keeps one (`null`/omitted = unknown). It lets
 * `resolveSessionModel` surface a variant the app never persisted — the case
 * for sessions created through the Agent API or a provider CLI — instead of
 * making the composer fall back to the browser's per-provider preference.
 * `isFallback` (upstream #1813) marks that the value is the catalog default,
 * so a session really running on the default can be told apart from a lookup
 * that found nothing.
 */
export type ProviderCurrentActiveModel = {
  model: string;
  effort?: string | null;
  isFallback?: boolean;
};

/**
 * Where a resolved session model came from.
 *
 * `session` means the app has recorded a model for this session (the user
 * picked one, or the session has been sent on at least once) and that value is
 * authoritative. `provider` means the session predates any app-recorded model
 * and the value was read back from the provider's own session state — the case
 * for sessions started directly in a provider CLI. `default` means neither was
 * available and the catalog default is standing in.
 *
 * Routes surface this so the frontend can tell a real selection apart from a
 * placeholder without re-deriving the precedence chain.
 */
export type ProviderSessionModelSource = 'session' | 'provider' | 'default';

/**
 * The model one session runs with, its persisted reasoning effort when one has
 * been recorded, and where the model answer came from.
 *
 * Returned by `providerModelsService.resolveSessionModel` and used by the
 * `/models`, `/cost` and `/status` commands, the active-model route, and the
 * composer's model picker so every surface agrees on one answer.
 */
export type ProviderSessionModel = {
  provider: LLMProvider;
  sessionId: string | null;
  model: string;
  /** NULL means this session has not recorded an effort choice yet. */
  effort: string | null;
  source: ProviderSessionModelSource;
};











/**
 * Announces that a runtime's new provider session id *replaces* the session the
 * run started on, rather than being that session's first mapping.
 *
 * Consumers: `ChatSessionWriter` forwards it to the chat run registry, which
 * moves the app session row onto the replacement provider session and
 * transcript. The only producer today is Claude's runtime: editing the first
 * prompt starts a fresh SDK session (the run carries `resumeFromScratch`), so
 * the conversation's transcript moves to a new file while the app session id
 * must stay the same.
 */
/**
 * One earlier part of a conversation whose context was cleared, shared by the
 * database module (which records it) and the providers module (which reads it
 * back as history). Ported from upstream v1.37.11 (#1787).
 * `providerSessionId` and `jsonlPath` address the provider transcript the
 * session ran on before the clear; `jsonlPath` is null when the provider keeps
 * no per-session file. `clearedAt` is an ISO timestamp and is where the
 * "context cleared" marker sits in the stitched history.
 */
export type ClearedContextSegment = {
  providerSessionId: string;
  jsonlPath: string | null;
  clearedAt: string;
};

export type ProviderSessionIdReplacement = {
  /**
   * Transcript the replacement session writes. Null when the superseded
   * transcript was unknown; the row's path is then cleared and the filesystem
   * watcher fills it in once the new file appears.
   */
  transcriptPath: string | null;
  /** Set by the server on the row marking where the session's context was cleared (upstream #1787). */
  contextCleared?: boolean;
};

/**
 * Output gateway shared by WebSocket and SSE provider runs.
 *
 * Runtime adapters only depend on this structural surface, which keeps them
 * independent from the transport that ultimately delivers normalized events.
 */
export type ProviderRuntimeWriter = {
  send(data: unknown): void;
  /**
   * Records the provider-native session id the run is using.
   *
   * `replacement` is present only when the engine abandoned the session the
   * run resumed and started another one (Claude, after its first prompt was
   * edited); a plain announcement omits it.
   */
  setSessionId?(sessionId: string, replacement?: ProviderSessionIdReplacement): void;
  userId?: string | number | null;
  isWebSocketWriter?: boolean;
};

export type ProviderPermissionDecision = {
  allow: boolean;
  updatedInput?: unknown;
  message?: string;
  rememberEntry?: unknown;
  /** Optional follow-up user note attached to an approval decision. */
  note?: string;
  /** When true, refuse committing the decision if note delivery cannot be staged. */
  requireNote?: boolean;
};

//----------------- ANTIGRAVITY ACP ------------

/** A method notification sent by agy over ACP stdio. The payload is narrowed by each consumer. */
export type AcpNotification = { method: string; params: unknown };

/**
 * Decision delivered by the ACP card bridge to a suspended Antigravity turn.
 * Expiry denies the pending action. Abort settles the cancelled turn without a
 * follow-up prompt. Closure (the ACP connection or the turn ended under the
 * card) retracts the cards so waiters settle without an answer.
 */
export type AcpCardOutcome = ProviderPermissionDecision & {
  aborted?: boolean;
  expired?: boolean;
  /** Set by the retraction sites when the connection or the turn closed. */
  closed?: boolean;
};

// ---------------------------

export type ProviderRuntimePermissionGateway = {
  resolve(requestId: string, decision: ProviderPermissionDecision): void;
  /** Resolves one card and returns a structured receipt (optional; falls back to resolve). */
  resolveWithReceipt?(
    requestId: string,
    decision: ProviderPermissionDecision,
  ): Promise<PermissionDecisionReceipt | null>;
  listPending(sessionId: string): unknown[];
  /** Recent approval-note delivery statuses for a session, restored on subscribe/reconnect. */
  listApprovalNoteStatuses?(sessionId: string): ApprovalNoteStatus[];
};

//----------------- CODEX AUTOMATIC SESSION TITLES ------------
/**
 * Immutable identity captured after a successful normal user turn. Providers'
 * runtime, title scheduler and title client use it to reject late work after
 * thread replacement. `models` is the runtime's discovered catalog snapshot;
 * `initialPrompt` is supplied only when this turn created the native thread.
 */
export type CodexSessionTitleTarget = {
  appSessionId: string;
  nativeThreadId: string;
  /** Zero requests a manager-owned transient worker after a short chat connection. */
  generation: number;
  /** Manager record key when a transient worker serves a different app-session key. */
  residentKey?: string;
  workingDirectory: string;
  model: string;
  models: ProviderModelsDefinition;
  initialPrompt?: string;
};

// ---------------------------
//----------------- ANTIGRAVITY AUTOMATIC SESSION TITLES ------------
/**
 * Immutable target captured after a successful normal Antigravity user turn.
 * Consumed by `antigravity-runtime.provider.ts` and `antigravity-session-title.service.ts`
 * to enqueue asynchronous Chinese title generation without blocking chat.
 * `isNewSession` records whether the turn created the native conversation; actual
 * eligibility is governed by the persisted one-shot `sessions.auto_title_status`.
 */
export type AntigravitySessionTitleTarget = {
  appSessionId: string;
  nativeSessionId: string;
  workingDirectory: string;
  isNewSession: boolean;
  /** Optional runtime-discovered model catalog snapshot used to verify title model availability. */
  models?: ProviderModelsDefinition;
  initialPrompt?: string;
};

// ---------------------------
//----------------- RESIDENT TASK BRIDGE ------------
/** Trusted process identity issued by providers and verified by task-continuations. */
export type TaskBridgeCredentialContext = {
  userId: string | number;
  appSessionId: string;
  generation: number;
};

/**
 * A tool invocation observed on the owning resident connection, never supplied
 * by the HTTP caller. Providers attach the current run capability only after
 * binding its native turn; task-continuations compares arguments and generation.
 */
export type TaskBridgeEngineCall = {
  appSessionId: string;
  generation: number;
  threadId: string;
  turnId: string | null;
  callId: string;
  server: string;
  tool: string;
  arguments: Record<string, unknown>;
  runToken: string;
};

// ---------------------------
/**
 * Provider-scoped application capabilities supplied to a runtime for one run.
 *
 * Keeping these lookups outside concrete SDK/CLI adapters prevents the
 * adapters from importing services that resolve back through providerRegistry.
 */
export type ProviderRuntimeContext = {
  resolveProviderSessionId(sessionId: string | null | undefined): string | null;
  resolveResumeModel(
    sessionId: string | undefined,
    requestedModel?: string | null,
  ): Promise<string | undefined>;
  getProviderModels(): Promise<ProviderModelsDefinition>;
  normalizeMessage(raw: unknown, sessionId: string | null): NormalizedMessage[];
  /**
   * Publishes one event to a session outside any run.
   *
   * A provider that stays resident keeps working after its round ended — the
   * engine starts a turn of its own to report a background result. The
   * gateway owns the session's sequence numbers, audience and replay buffer,
   * so the runtime only supplies the event; the gateway decides where it goes.
   */
  publishSessionEvent?(appSessionId: string, message: NormalizedMessage): void;
  /**
   * Issues the narrow credential a resident process carries.
   *
   * A resident process outlives the round that started it, so it cannot
   * carry the round's capability; it carries a bridge credential instead,
   * and the host matches every call against the engine call it observed.
   */
  createBridgeCredential?(input: {
    userId: string;
    appSessionId: string;
    generation: number;
  }): { token: string } | null;
  /**
   * Revokes a bridge credential, for example when the process that carried
   * it is gone.
   */
  revokeBridgeCredential?(token: string): void;
  /**
   * Registers one MCP tool call the engine made.
   *
   * A resident process outlives the round that started it, so the host
   * cannot take the round's authority from the process. It takes it from the
   * engine call it observed, and this is how that call reaches the host.
   */
  registerEngineToolCall?(call: TaskBridgeEngineCall): void;
  /**
   * The engine's transcript file for an app session, or null when it is not
   * known yet. A runtime whose process outlives a turn reads it to notice
   * another process continuing the conversation in the meantime.
   */
  resolveTranscriptPath?(appSessionId: string): string | null;
  /** Optional provider hook for clearing incomplete real-time state at a terminal run outcome. */
  resetLiveMessageState?(sessionId: string): void;
  isProviderInstalled(): Promise<boolean>;
  /**
   * Builds the SDK query for a run. Production leaves this unset and the
   * runtime uses the SDK's own; tests supply a scripted stream so the hold
   * and background-work paths can be driven without a CLI process.
   */
  createQuery?: (input: { prompt: AsyncIterable<unknown>; options: AnyRecord }) => AsyncIterable<unknown> & {
    interrupt(): Promise<void>;
    stopTask?(taskId: string): Promise<void>;
  };
};

export type ProviderRunFunction = (
  command: string,
  options: AnyRecord,
  writer: ProviderRuntimeWriter,
) => Promise<unknown>;

/**
 * Shared options used to fetch historical provider messages.
 *
 * Consumers should pass provider-specific lookup hints (`projectPath`) only
 * when the selected provider requires them.
 *
 * `providerSessionId` is the provider-native session id from the sessions
 * index (transcript file name / provider database key). Provider adapters
 * must use it — never the app-facing session id they were called with — when
 * matching transcript rows on disk, because app-created sessions use an
 * app-allocated id that the provider has never seen.
 *
 * `transcriptPath` reads that transcript file instead of the one the session
 * row points at. It is how an earlier part of a conversation — one its context
 * was cleared off — is read back, and must be paired with that part's own
 * `providerSessionId`. Only readers that parse a per-session file honour it.
 */
export type FetchHistoryOptions = {
  projectPath?: string;
  limit?: number | null;
  offset?: number;
  providerSessionId?: string;
  transcriptPath?: string;
};

/**
 * Standardized response payload returned from provider history readers.
 *
 * Use this as the contract for APIs that return paginated conversation history.
 */
export type FetchHistoryResult = {
  messages: NormalizedMessage[];
  total: number;
  hasMore: boolean;
  offset: number;
  limit: number | null;
  tokenUsage?: unknown;
};

// ---------------------------
//----------------- PROVIDER SKILL TYPES ------------
/**
 * Scope where a provider skill definition was discovered.
 *
 * Provider skill adapters should use this to describe the origin of each
 * skill markdown file without leaking provider-specific folder names into route
 * contracts. `repo` is used for Codex repository lookup locations, while
 * `project` is used for providers that treat workspace-local skills as project
 * scoped.
 */
export type ProviderSkillScope = 'user' | 'project' | 'plugin' | 'repo' | 'admin' | 'system';

/**
 * Shared input accepted by provider skill listing operations.
 *
 * Routes pass `workspacePath` when a caller wants project/repository skills for
 * a specific folder. Providers should fall back to the backend process cwd when
 * this option is omitted.
 */
export type ProviderSkillListOptions = {
  workspacePath?: string;
};

/**
 * One supporting file bundled with an uploaded provider skill.
 *
 * `relativePath` is resolved below the installed skill directory and must never
 * be absolute or contain traversal segments. Text files may use `utf8`; binary
 * scripts and assets should use `base64` so JSON transport does not corrupt
 * their bytes.
 */
export type ProviderSkillCreateFile = {
  relativePath: string;
  content: string;
  encoding: 'utf8' | 'base64';
};

/**
 * One skill markdown payload submitted for provider-managed installation.
 *
 * `content` is the raw markdown body that will be written to `SKILL.md`.
 * `directoryName` lets callers control the target folder name explicitly when
 * they want stable filesystem paths that differ from the markdown front matter
 * `name` field. `fileName` is optional upload metadata used only as a final
 * fallback when no directory name or front matter name is present. `files`
 * carries scripts, references, and other files from a complete skill folder.
 */
export type ProviderSkillCreateEntry = {
  content: string;
  directoryName?: string;
  fileName?: string;
  files?: ProviderSkillCreateFile[];
};

/**
 * Shared input accepted by provider skill creation operations.
 *
 * The service layer batches multiple skill definitions in one request. Each
 * entry can contain only markdown or a complete skill folder.
 */
export type ProviderSkillCreateInput = {
  entries: ProviderSkillCreateEntry[];
};

export type ProviderSkillRemoveInput = {
  directoryName: string;
};

/**
 * Normalized skill record returned by provider skill adapters.
 *
 * The `command` value is the exact invocation text the selected provider expects
 * for this skill. Claude plugin skills use a namespaced command such as
 * `/plugin-name:skill-name`, while Codex skills use the `$skill-name` form.
 * `sourcePath` points to the skill markdown file that produced the record so
 * callers can distinguish duplicate skill names across scopes.
 */
export type ProviderSkill = {
  provider: LLMProvider;
  name: string;
  description: string;
  command: string;
  scope: ProviderSkillScope;
  sourcePath: string;
  pluginName?: string;
  pluginId?: string;
};

/**
 * Internal source descriptor consumed by shared provider skill discovery logic.
 *
 * Concrete provider adapters build these records from their native lookup rules.
 * The shared skills provider then scans `rootDir` for child skill markdown files
 * and uses `commandForSkill` or `commandPrefix` to produce the provider-specific
 * invocation command. Set `recursive` only when a provider stores skills under
 * arbitrary nested folders below the source root.
 */
export type ProviderSkillSource = {
  scope: ProviderSkillScope;
  rootDir: string;
  recursive?: boolean;
  commandPrefix?: '/' | '$';
  commandForSkill?: (skillName: string) => string;
  pluginName?: string;
  pluginId?: string;
};

// ---------------------------
//----------------- SHARED ERROR TYPES ------------
/**
 * Optional metadata used when constructing application-level errors.
 *
 * `statusCode` should reflect the HTTP response status, while `code` identifies
 * the stable machine-readable error category.
 */
export type AppErrorOptions = {
  code?: string;
  statusCode?: number;
  details?: unknown;
};

// ---------------------------
//----------------- MCP TYPES ------------


/**
 * Normalized MCP server model exposed to frontend and route handlers.
 *
 * Provider adapters should map provider-native config to this structure before
 * returning results.
 */
export type ProviderMcpServer = {
  provider: LLMProvider;
  name: string;
  scope: McpScope;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
};

/**
 * Payload for create/update MCP server operations.
 *
 * Routes and services should accept this type, validate it, and then persist it
 * through provider-specific MCP repositories.
 */
export type UpsertProviderMcpServerInput = {
  name: string;
  scope?: McpScope;
  transport: McpTransport;
  workspacePath?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
  url?: string;
  headers?: Record<string, string>;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: Record<string, string>;
};

// ---------------------------
//----------------- PROVIDER AUTH TYPES ------------
/**
 * Records that an API-key style credential is taking precedence over a
 * still-valid subscription login in `~/.claude/.credentials.json`.
 *
 * Claude Code always prefers `ANTHROPIC_AUTH_TOKEN` / `ANTHROPIC_API_KEY` over
 * the OAuth login written by `claude /login`, so when both exist every request
 * is billed to the key (pay-as-you-go) rather than the subscription — usually
 * without the user realising it. The Claude auth provider fills this in so the
 * settings UI can say which variable won and where it was found; the fix
 * differs per source (unset the variable and restart the server for
 * `process_env`, edit the `env` block of `~/.claude/settings.json` for
 * `settings_file`). It is never set when the login in the credentials file is
 * missing or expired, because then nothing is being bypassed.
 */
export type ProviderAuthSubscriptionOverride = {
  /** The environment variable Claude Code is using instead of the login. */
  variable: 'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN';
  /** Where that variable was found: the server process env or the settings.json env block. */
  source: 'process_env' | 'settings_file';
  /** Email recorded in the credentials file for the bypassed login, when known. */
  subscriptionEmail: string | null;
};

/**
 * Authentication status result returned by provider health checks.
 *
 * This shape is consumed by settings/status endpoints to report installation and
 * credential state for each provider.
 */
export type ProviderAuthStatus = {
  installed: boolean;
  provider: LLMProvider;
  /**
   * Version of the CLI the provider runs, as its `--version` printed it
   * (`2.1.295`, `2026.07.20-8cc9c0b`), or null when it is not installed or
   * printed no version.
   */
  installedVersion?: string | null;
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error?: string;
  /**
   * Provider-suggested login command for the terminal-based login modal.
   *
   * Only providers whose login requires a resolved absolute engine path
   * (zcode: `node <engine-path> login`) populate it; the frontend falls back
   * to its own static per-provider command when absent.
   */
  loginCommand?: string | null;
  /**
   * Present only when `method` is `api_key` and a valid subscription login is
   * being bypassed; see ProviderAuthSubscriptionOverride. Omitted otherwise so
   * existing consumers that never look for it are unaffected.
   */
  subscriptionOverride?: ProviderAuthSubscriptionOverride;
  /**
   * Antigravity-only account evidence. 'stored' means local credentials
   * exist but ACP has not verified this generation. 'verified' is the most
   * recent successful real session handshake, not a fresh online check.
   * 'auth_required' denotes an explicit ACP rejection; 'unknown' is absent
   * or inconclusive evidence. Optional tier is provider-reported, never
   * inferred from quota or email. observedAt is epoch milliseconds.
   */
  antigravityAccount?: {
    state: 'stored' | 'verified' | 'auth_required' | 'unknown';
    /** Expiry of the last plan label in epoch milliseconds, independent of handshake freshness. */
    tierExpiresAt?: number;
    tier?: string;
    observedAt?: number;
  };
};

// ---------------------------
//----------------- SHARED DATABASE CREDENTIAL TYPES ------------
/**
 * Safe credential view returned by credential listing APIs.
 *
 * This intentionally excludes the raw credential secret while still exposing
 * metadata needed for UI rendering and management operations.
 */

/**
 * What one installed CLI's `--version` (or equivalent) answered, used by the
 * Settings page's CLI-version card and its updater. `version` is null when the
 * command did not exit 0 or printed nothing that looks like a version.
 */
export type CliVersionProbe = {
  installed: boolean;
  exitCode: number | null;
  version: string | null;
};

export type CredentialPublicRow = {
  id: number;
  credential_name: string;
  credential_type: string;
  description: string | null;
  created_at: string;
  is_active: number;
};

/**
 * Result returned after creating a credential record.
 *
 * Use this return shape when callers need the created id and display metadata,
 * but must never receive the stored secret value.
 */
export type CreateCredentialResult = {
  id: number | bigint;
  credentialName: string;
  credentialType: string;
};

// ---------------------------
//----------------- PROJECT PERSISTENCE TYPES ------------
/**
 * Canonical project row shape returned by the projects repository.
 *
 * Use this type whenever backend services need to pass around one database
 * project record without leaking raw SQL row typing across modules.
 */
export type ProjectRepositoryRow = {
  project_id: string;
  project_path: string;
  custom_project_name: string | null;
  isStarred: number;
  isArchived: number;
};

/**
 * Result category returned by `projectsDb.createProjectPath`.
 *
 * `created` means a fresh row was inserted, `reactivated_archived` means an
 * existing archived path was accepted and updated, and `active_conflict` means
 * an already-active path blocked project creation.
 */
export type CreateProjectPathOutcome =
  | 'created'
  | 'reactivated_archived'
  | 'active_conflict';

/**
 * Structured result returned by project-path upsert operations.
 *
 * Services should use this result to decide whether a request succeeded,
 * should return a conflict, or needs follow-up retrieval of row metadata.
 */
export type CreateProjectPathResult = {
  outcome: CreateProjectPathOutcome;
  project: ProjectRepositoryRow | null;
};

/**
 * Validation result for user-supplied workspace/project paths.
 *
 * `resolvedPath` is present only when validation succeeds. `error` is present
 * only when validation fails and is suitable for user-facing diagnostics.
 */
export type WorkspacePathValidationResult = {
  valid: boolean;
  resolvedPath?: string;
  error?: string;
};

// ---------------------------
//----------------- GIT COMMAND EXECUTION AND WORKTREE MANAGEMENT ------------
/**
 * Captured output of one completed `git` invocation.
 *
 * Returned by `GitCommandRunner` and `GitProcessRunner` implementations so the
 * git and worktree services can read both streams without caring about
 * process plumbing.
 */
export type GitCommandResult = {
  stdout: string;
  stderr: string;
};

/**
 * Executes `git <args>` inside `cwd` and resolves with the captured output.
 *
 * All worktree services receive their git access through this contract so
 * tests can inject a fake runner instead of spawning real processes. The
 * promise must reject (with `stderr` attached when available) on a non-zero
 * exit code.
 */
export type GitCommandRunner = (args: string[], cwd: string) => Promise<GitCommandResult>;

/**
 * Executes `command args...` inside `options.cwd` and resolves with the captured output.
 *
 * This is the `spawnAsync` shape the Git routes module injects into its typed
 * services (branch deletion, branch compare) so their tests can substitute a
 * fake runner. Like `GitCommandRunner`, the promise must reject on a non-zero
 * exit code, with `stderr` attached to the error when available.
 */
export type GitProcessRunner = (
  command: string,
  args: string[],
  options: { cwd: string },
) => Promise<GitCommandResult>;

/**
 * One entry parsed from `git worktree list --porcelain`.
 *
 * This is the raw repository-level view (path/HEAD/branch/flags) before any
 * enrichment with project links or ahead/behind counts. `branch` is null for
 * detached-HEAD worktrees.
 */
export type WorktreePorcelainEntry = {
  path: string;
  headSha: string | null;
  branch: string | null;
  isDetached: boolean;
  isLocked: boolean;
  isPrunable: boolean;
};

/**
 * Fully enriched worktree row served to the UI.
 *
 * Extends the porcelain entry with everything the Worktrees panel renders:
 * dirty-file count, ahead/behind relative to the base branch (the branch
 * checked out in the main worktree), last-commit metadata, and the CloudCLI
 * project row linked to the worktree directory (if one was registered).
 */
export type WorktreeDescriptor = {
  path: string;
  branch: string | null;
  headSha: string | null;
  isMain: boolean;
  isCurrent: boolean;
  isLocked: boolean;
  isDetached: boolean;
  /** Git has registered this worktree but its directory is gone (`prunable`); it cannot be inspected, opened or merged. */
  isPrunable: boolean;
  changedFileCount: number;
  ahead: number;
  behind: number;
  lastCommitSubject: string | null;
  lastCommitDate: string | null;
  linkedProjectId: string | null;
  linkedProjectArchived: boolean;
};

/**
 * Response payload of `GET /api/worktrees`.
 *
 * `baseBranch` is the branch checked out in the main worktree — the merge
 * target offered by the UI. `worktrees` always lists the main worktree first.
 */
export type WorktreeListResult = {
  repositoryRoot: string;
  baseBranch: string | null;
  worktrees: WorktreeDescriptor[];
};

// ---------------------------
//----------------- WORKTREE SERVICE INPUTS AND RESULTS ------------
/**
 * Input accepted by the worktree-listing workflow.
 *
 * `projectPath` may point at the main checkout or any linked worktree. The
 * service uses Git to resolve the complete repository-level worktree list.
 */
export type ListWorktreesInput = {
  projectPath: string;
};

/**
 * Input accepted when creating a linked Git worktree.
 *
 * `branch` is checked out when it already exists, otherwise it is created from
 * `baseBranch`. When `baseBranch` is omitted, the main worktree branch is used.
 */
export type CreateWorktreeInput = {
  projectPath: string;
  branch: string;
  baseBranch?: string | null;
};

/**
 * Result of successfully creating a linked Git worktree.
 *
 * `createdBranch` distinguishes a new branch from an existing branch checkout,
 * allowing API clients to accurately describe what Git changed.
 */
export type CreateWorktreeResult = {
  worktreePath: string;
  branch: string;
  createdBranch: boolean;
};

/**
 * Result of atomically creating and registering a worktree for project use.
 *
 * The Worktrees application service compensates the Git creation if project
 * registration fails, so routes only receive this shape after both steps pass.
 */
export type CreateAndOpenWorktreeResult = CreateWorktreeResult & {
  project: WorktreeProjectView;
};

/**
 * Input accepted when registering an existing worktree as a CloudCLI project.
 *
 * The service verifies that `worktreePath` belongs to the repository containing
 * `projectPath` before it creates or restores any project record.
 */
export type OpenWorktreeInput = {
  projectPath: string;
  worktreePath: string;
};

/**
 * Project view returned after a worktree is opened in CloudCLI.
 *
 * This deliberately mirrors the project-selection payload used by the Projects
 * module so the frontend can switch to the worktree without another lookup.
 */
export type WorktreeProjectView = {
  projectId: string;
  path: string;
  fullPath: string;
  displayName: string;
  isStarred: boolean;
  sessions: [];
  sessionMeta: { hasMore: false; total: 0 };
};

//--------------------------- SESSION WORKTREE PLACEMENT ------------
/**
 * The main checkout a linked git worktree belongs to, resolved from the
 * worktree directory itself.
 *
 * Produced by the Worktrees module's `resolveWorktreeHome` and consumed by the
 * session worktree placement policy, which reunifies engine sessions that an
 * engine (currently OpenCode) rebound from a project's main checkout into one
 * of its worktrees.
 */
export type WorktreeHome = {
  /** Absolute path of the repository's main worktree. */
  rootPath: string;
  /** Branch checked out in the linked worktree; null when detached. */
  branch: string | null;
};

/**
 * Async lookup from a session directory to the main checkout of the git
 * worktree it belongs to.
 *
 * Implementations must resolve to null (never throw) when the directory is not
 * a linked worktree — plain checkouts, missing directories, and non-repository
 * paths are all ordinary answers here, because every indexed session passes
 * through the lookup once per cache TTL.
 */
export type WorktreeHomeResolver = (directory: string) => Promise<WorktreeHome | null>;

/**
 * The worktree a session actually runs in, recorded alongside its owning
 * (main-checkout) project.
 *
 * Written by the session synchronizers after placement resolution and surfaced
 * to the frontend so the workspace header can label a reunified session with
 * its branch. Both fields are null for sessions running in their project's
 * main checkout.
 */
export type SessionWorktreeInfo = {
  path: string;
  branch: string | null;
};

// ---------------------------

/**
 * Input accepted when removing a linked Git worktree.
 *
 * `force` permits removal with local changes. `deleteBranch` requests
 * best-effort branch cleanup after the worktree directory is removed.
 */
export type RemoveWorktreeInput = {
  /** Execution cleanup must only remove the branch assigned to its task. */
  expectedBranch?: string;
  projectPath: string;
  worktreePath: string;
  force?: boolean;
  deleteBranch?: boolean;
};

/**
 * Result of removing a linked Git worktree.
 *
 * `archivalError` reports best-effort project archival failure after Git has
 * already removed the worktree, allowing callers to represent partial success.
 */
export type RemoveWorktreeResult = {
  removedPath: string;
  branch: string | null;
  branchDeleted: boolean;
  archivedProjectId: string | null;
  archivalError: string | null;
};

/**
 * Input accepted when merging a linked worktree into the main worktree branch.
 *
 * The service verifies both worktrees are clean, supports squash and regular
 * merges, and may remove the source worktree after a successful merge.
 */
export type MergeWorktreeInput = {
  projectPath: string;
  worktreePath: string;
  squash?: boolean;
  message?: string | null;
  removeAfterMerge?: boolean;
  /** When `removeAfterMerge` is true, controls whether the merged branch is deleted (defaults to `true` for UI compatibility). */
  deleteBranch?: boolean;
};

/**
 * Result of a completed worktree merge.
 *
 * `removedWorktree` is populated only when post-merge removal succeeds.
 * `cleanupError` reports failed optional removal without misrepresenting the
 * already-completed merge as a failure.
 */
export type MergeWorktreeResult = {
  mergedBranch: string;
  targetBranch: string;
  squash: boolean;
  removedWorktree: RemoveWorktreeResult | null;
  cleanupError: string | null;
};

// ---------------------------
//----------------- WORKTREE MODULE DEPENDENCY CONTRACTS ------------
/**
 * Filesystem capability required by the Worktrees module.
 *
 * Production wiring checks the real filesystem; unit tests provide a small
 * deterministic fake so worktree creation never touches developer directories.
 */
export type WorktreeFileSystem = {
  pathExists(candidatePath: string): Promise<boolean>;
};

/**
 * Project-management boundary consumed by Worktrees workflows.
 *
 * The Worktrees module uses this contract instead of importing Database or
 * Projects internals. Production adapters delegate through those modules'
 * `index.ts` barrels, while unit tests supply in-memory functions.
 */
export type WorktreeProjectGateway = {
  getProjectPathById(projectId: string): string | null;
  getProjectByPath(projectPath: string): ProjectRepositoryRow | null;
  createProject(input: {
    projectPath: string;
    customName: string;
  }): Promise<{
    outcome: 'created' | 'reactivated_archived';
    project: { projectId: string };
  }>;
  restoreProject(projectId: string): void | Promise<void>;
  archiveProject(projectId: string): void | Promise<void>;
};

/**
 * Complete application-service surface used by the Worktrees HTTP router.
 *
 * Routes parse transport values and call these functions; they do not import
 * repositories, filesystem adapters, Git runners, or individual service files.
 */
export type WorktreeServices = {
  resolveProjectPath(projectId: string): string;
  list(input: ListWorktreesInput): Promise<WorktreeListResult>;
  create(input: CreateWorktreeInput): Promise<CreateWorktreeResult>;
  createAndOpen(input: CreateWorktreeInput): Promise<CreateAndOpenWorktreeResult>;
  open(input: OpenWorktreeInput): Promise<WorktreeProjectView>;
  merge(input: MergeWorktreeInput): Promise<MergeWorktreeResult>;
  remove(input: RemoveWorktreeInput): Promise<RemoveWorktreeResult>;
};

// ---------------------------
//----------------- FILE TREE MODULE CONTRACTS ------------
/**
 * One filesystem item returned by the File Tree API.
 *
 * The service populates metadata without following symlinks. Listings are one
 * directory level deep, so a node never carries its children; the browser asks
 * for a directory's entries when it is expanded. The frontend uses the
 * absolute `path` as the stable identifier for editor and file-operation
 * requests.
 */
export type FileTreeNode = {
  name: string;
  path: string;
  type: 'file' | 'directory';
  size: number;
  modified: string | null;
  permissions: string;
  permissionsRwx: string;
  isSymlink?: boolean;
};

/**
 * Outcome for one directory requested from `FileTreeServices.listDirectories`.
 *
 * `request` echoes the path exactly as the browser sent it so batched answers
 * can be matched back to their requests. A readable directory carries its
 * visible entries (one level, directories first) and `truncated` when the
 * per-directory entry cap stopped the read early. A directory that cannot be
 * listed carries an error instead, without failing its siblings in the batch.
 */
export type FileTreeDirectoryListing =
  | { request: string; path: string; entries: FileTreeNode[]; truncated: boolean }
  | { request: string; error: { code: string; message: string } };

/**
 * One match returned by `FileTreeServices.searchFiles`.
 *
 * `relativePath` uses `/` separators and is relative to the project root, so
 * chat mentions and path matching can use it without knowing the server's
 * platform separator.
 */
export type FileTreeSearchMatch = FileTreeNode & { relativePath: string };

/**
 * Result of one project file search.
 *
 * `truncated` means more entries matched than `limit` allowed. `indexIncomplete`
 * means the project holds more files than the search index keeps, so some files
 * can never match until the project is narrowed.
 */
export type FileTreeSearchResult = {
  results: FileTreeSearchMatch[];
  truncated: boolean;
  indexIncomplete: boolean;
};

/**
 * Project file-listing capability behind File Tree search.
 *
 * Production runs ripgrep, which applies every nested `.gitignore` and
 * `.git/info/exclude` but not `.ignore`, global, or parent ignore files. It
 * returns project-relative file paths with `/` separators, skips every
 * directory named in `excludedDirectoryNames` at any depth, and stops after
 * `maximumFiles`, reporting `incomplete` when it had to. Unit tests supply an
 * in-memory list.
 */
export type FileTreeFileIndexer = {
  listFiles(input: {
    rootPath: string;
    excludedDirectoryNames: string[];
    maximumFiles: number;
  }): Promise<{ files: string[]; incomplete: boolean }>;
};

/**
 * Minimal directory-entry shape required during File Tree traversal.
 *
 * Production adapts Node `Dirent` objects to this structural contract. Tests
 * provide small handwritten entries and therefore never read real directories.
 */
export type FileTreeDirectoryEntry = {
  name: string;
  isDirectory(): boolean;
  /** Present on Node `Dirent`s; search uses it to index symlinks without following them. */
  isSymbolicLink?(): boolean;
};

/**
 * Minimal file-stat shape used for tree metadata and delete decisions.
 *
 * The numeric mode is converted to octal and rwx strings for the UI. `lstat`
 * supplies symlink state while `stat` is used when deciding file versus folder
 * deletion behavior.
 */
export type FileTreeStats = {
  size: number;
  mtime: Date;
  mode: number;
  isDirectory(): boolean;
  isSymbolicLink(): boolean;
};

/**
 * Complete filesystem capability injected into File Tree services.
 *
 * The production composition root delegates these operations to Node's fs
 * APIs. Unit tests provide deterministic path-keyed fakes so service tests
 * cannot inspect, write, rename, or delete developer files.
 */
export type FileTreeFileSystem = {
  access(candidatePath: string): Promise<void>;
  stat(candidatePath: string): Promise<FileTreeStats>;
  lstat(candidatePath: string): Promise<FileTreeStats>;
  // Streamed rather than returned as an array so a directory with millions of
  // children is abandoned at the entry limit instead of being materialized.
  openDirectory(directoryPath: string): AsyncIterable<FileTreeDirectoryEntry>;
  realpath(candidatePath: string): Promise<string>;
  readTextFile(filePath: string): Promise<string>;
  writeTextFile(filePath: string, content: string): Promise<void>;
  makeDirectory(directoryPath: string, recursive: boolean): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
  removeDirectory(directoryPath: string): Promise<void>;
  unlink(filePath: string): Promise<void>;
  copyFile(sourcePath: string, destinationPath: string): Promise<void>;
  createReadStream(filePath: string): Readable;
};

/**
 * Project lookup boundary consumed by File Tree workflows.
 *
 * File Tree services resolve DB-assigned project ids through this contract and
 * never import the Database module or its repositories directly.
 */
export type FileTreeProjectGateway = {
  getProjectPathById(projectId: string): string | null | Promise<string | null>;
};

/**
 * Workspace validation boundary used by filesystem browsing and folder creation.
 *
 * The injected validator enforces the configured workspace root and resolves
 * symlinks before the File Tree service exposes or mutates paths.
 */
export type FileTreeWorkspaceGateway = {
  rootPath: string;
  /**
   * The workspace root the viewer may read from — normally `rootPath`, so
   * transcript references to sibling workspace folders resolve like the file
   * browser lists them. `null` disables workspace-root reads entirely: the
   * composition root injects null when the configured `WORKSPACES_ROOT` is a
   * system-critical directory, and a misconfiguration must not widen the read
   * policy. Write endpoints do not consult this.
   */
  readOnlyRoot: string | null;
  validatePath(
    candidatePath: string,
    options?: { allowDriveRoot?: boolean },
  ): Promise<WorkspacePathValidationResult>;
  /**
   * Resolves a path readable outside the workspace root — the system temp
   * directory and the Claude projects directory — or `null` when it is not
   * one. Read-only: the write policy is `validatePath` and it does not consult
   * this.
   */
  resolveReadOnlyRootPath(candidatePath: string): Promise<string | null>;
};

/**
 * Uploaded-file record passed from the Multer transport adapter into the File
 * Tree service.
 *
 * Transport-specific field names are normalized so upload workflows do not
 * depend on Express or Multer types.
 */
export type FileTreeUploadedFile = {
  originalName: string;
  temporaryPath: string;
  size: number;
  mimeType: string;
};

/**
 * Logger boundary for expected File Tree diagnostics.
 *
 * Production delegates to the server console. Unit tests use no-op or captured
 * loggers and never patch the global console singleton.
 */
export type FileTreeLogger = {
  error(message: string, error?: unknown): void;
};

/**
 * Required production dependencies for the File Tree application service.
 *
 * Filesystem, project lookup, workspace policy, MIME detection, concurrency,
 * and logging are all explicit so service construction has no hidden process,
 * repository, or machine-wide defaults.
 */
export type FileTreeServiceDependencies = {
  fileSystem: FileTreeFileSystem;
  projects: FileTreeProjectGateway;
  workspace: FileTreeWorkspaceGateway;
  resolveMimeType(filePath: string): string;
  fileSystemConcurrency: number;
  logger: FileTreeLogger;
  /** Lists a project's visible files for search; see `FileTreeFileIndexer`. */
  fileIndexer: FileTreeFileIndexer;
  /** Millisecond clock used to expire cached search indexes. */
  now(): number;
  /**
   * Absolute directory roots the service may read text files from outside any
   * project. Populated by the composition root (currently the Antigravity
   * brain directories, so chat-linked plan documents can be opened read-only);
   * every path outside these roots is rejected with `PATH_NOT_ALLOWED`.
   */
  externalReadOnlyRoots: string[];
  /**
   * Optional absolute roots whose targets may be browsed and read through
   * symlinks inside a project without granting write access. Populated by the
   * composition root from `CLOUDCLI_EXTRA_READ_ROOTS`.
   */
  symlinkReadOnlyRoots?: string[];
  /**
   * Optional absolute roots whose targets may be browsed, read, edited,
   * uploaded to, renamed, and deleted through symlinks inside a project.
   * Populated by the composition root only from explicitly configured
   * `WORKSPACES_ROOTS` / `WORKSPACES_ROOT` entries (never the default home
   * directory fallback or system-critical paths).
   */
  symlinkWritableRoots?: string[];
  /**
   * Optional resolver that returns the absolute worktree root directories for
   * a given project root. Used to allow dynamic read-only access to files inside
   * linked Git worktrees without relaxing project write boundaries.
   */
  resolveWorktreeRoots?: (projectRoot: string) => Promise<string[]>;
  /**
   * Optional provider for available system drive roots (e.g. on Windows).
   */
  getAvailableDrives?: () => Promise<string[]>;
};

/**
 * Complete File Tree application-service surface consumed by HTTP routes.
 *
 * Routes parse transport inputs and call these methods; they never resolve
 * project repositories, validate filesystem ownership, or perform filesystem
 * mutations themselves.
 */
export type FileTreeServices = {
  browseWorkspace(inputPath: string | null): Promise<{
    path: string;
    suggestions: Array<{ path: string; name: string; type: 'directory' }>;
    drives?: string[];
  }>;
  createWorkspaceFolder(folderPath: string): Promise<{ success: true; path: string }>;
  readTextFile(projectId: string, filePath: string): Promise<{ content: string; path: string }>;
  /**
   * Reports one readable file's size without reading its contents. Resolution
   * follows the same rules as `readTextFile` — project-relative paths inside
   * the project root, absolute paths inside the read-only roots — so anything
   * this admits could also be opened. Exists so chat file links can show the
   * large-file confirmation before the editor loads the whole document.
   */
  statFile(projectId: string, filePath: string): Promise<{ size: number }>;
  /**
   * Reads a text file outside any project root. The path must resolve inside
   * one of the injected `externalReadOnlyRoots`, or within a linked worktree of
   * `projectId` when provided; there is deliberately no write counterpart, so
   * external files can never be modified through the API.
   */
  readExternalTextFile(filePath: string, projectId?: string): Promise<{ content: string; path: string }>;
  /**
   * Opens a stream for a media or binary file outside any project root. The path
   * must resolve inside one of the injected `externalReadOnlyRoots`, or within a
   * linked worktree of `projectId` when provided.
   */
  openExternalFile(filePath: string, projectId?: string): Promise<{ contentType: string; stream: Readable }>;
  /** 媒体检查重新校验项目和外部目录的规范路径，不创建传输流。 */
  resolveMediaPath(input: { path: string; projectId?: string; external: boolean }): Promise<{ path: string; contentType: string }>;
  openFile(projectId: string, filePath: string): Promise<{ contentType: string; stream: Readable }>;
  /**
   * Checks whether chat Markdown path references resolve under the same rules
   * as file reads without reading file contents. Absolute paths must sit
   * inside an external read-only root or a linked worktree, with the project
   * boundary as fallback when `projectId` is supplied; relative paths resolve
   * inside the project root. Never rejects for a single path: each item gets
   * one HTTP-style status as described on `FileTreePathExistenceResult`.
   */
  checkPathsExist(items: PathExistenceRequest[]): Promise<PathExistenceResult[]>;
  saveTextFile(projectId: string, filePath: string, content: string): Promise<{
    success: true;
    path: string;
    message: string;
  }>;
  /**
   * Lists several directories of a project one level deep. Each path is
   * project-relative (`''` is the root) or absolute inside the project; it is
   * realpath-checked against the project root, so traversal and symlinks out of
   * the project are refused per path. Entries hidden by hard exclusions and the
   * `.gitignore` chain from the root down are omitted. With `showHidden` the
   * ignore rules and fallback names are skipped and only the `.git`, `.svn`,
   * and `.hg` metadata directories stay excluded.
   */
  listDirectories(
    projectId: string,
    paths: string[],
    options?: { showHidden?: boolean },
  ): Promise<FileTreeDirectoryListing[]>;
  /**
   * Searches a project's visible files (and, for `type: 'any'`, the
   * directories that contain them) by case-insensitive substring tokens over
   * the relative path, best name matches first. An empty query returns the
   * first entries in path order.
   */
  searchFiles(input: {
    projectId: string;
    query: string;
    limit: number;
    type: 'file' | 'any';
  }): Promise<FileTreeSearchResult>;
  createEntry(input: {
    projectId: string;
    parentPath: string;
    type: 'file' | 'directory';
    name: string;
  }): Promise<{ success: true; path: string; name: string; type: 'file' | 'directory'; message: string }>;
  renameEntry(input: { projectId: string; oldPath: string; newName: string }): Promise<{
    success: true;
    oldPath: string;
    newPath: string;
    newName: string;
    message: string;
  }>;
  deleteEntry(input: { projectId: string; targetPath: string }): Promise<{
    success: true;
    path: string;
    type: 'file' | 'directory';
    message: string;
  }>;
  storeUploadedFiles(input: {
    projectId: string;
    targetPath: string;
    relativePaths: string[];
    requestedFileCount: number;
    files: FileTreeUploadedFile[];
  }): Promise<{
    success: true;
    files: Array<{ name: string; path: string; size: number; mimeType: string }>;
    uploadedCount: number;
    requestedFileCount: number;
    targetPath: string;
    message: string;
  }>;
};

// ---------------------------
//----------------- VOICE MODULE CONTRACTS ------------
/**
 * Per-request voice settings parsed from authenticated HTTP headers.
 *
 * The Voice routes create this value from the optional `x-voice-*` headers and
 * pass it to the Voice service. Empty values mean "use the server-configured
 * default"; the backend base URL is intentionally absent because clients must
 * never control the server's outbound destination.
 */
export type VoiceRequestOverrides = {
  apiKey?: string;
  ttsModel?: string;
  ttsVoice?: string;
  ttsFormat?: string;
};

/**
 * Successful speech payload returned by the Voice service.
 *
 * The route copies `contentType` to the client response and pipes `body`
 * without buffering the complete synthesized audio in application memory.
 */
export type VoiceSpeechPayload = {
  contentType: string;
  body: ReadableStream<Uint8Array> | null;
};

/**
 * Explicit service result used by Voice routes instead of transport-aware
 * exceptions.
 *
 * Services return `ok: false` with the exact client status/message for expected
 * backend, validation, and timeout failures. Routes only translate the result
 * into HTTP output, while unexpected programming errors still reject normally.
 */
export type VoiceServiceResult<TValue> =
  | { ok: true; value: TValue }
  | { ok: false; status: number; error: string };

/**
 * Complete application-service surface consumed by the Voice HTTP router.
 *
 * The composition root supplies a concrete implementation with environment
 * configuration and an injected outbound HTTP adapter. Unit tests use the same
 * contract with handwritten fetch fakes and never patch global state.
 */
export type VoiceService = {
  getHealth(): { configured: boolean };
  synthesizeSpeech(input: {
    text: string;
    overrides: VoiceRequestOverrides;
  }): Promise<VoiceServiceResult<VoiceSpeechPayload>>;
};

// ---------------------------
//----------------- CLI MODULE CONTRACTS ------------
/**
 * Output boundary used by the CLI and Sandbox services.
 *
 * Production wiring delegates to the real console. Unit tests collect these
 * calls in arrays, which keeps command assertions deterministic and avoids
 * monkey-patching the global console singleton.
 */
export type CliOutput = {
  log(message?: string): void;
  error(message?: string): void;
};

/**
 * Minimal synchronous filesystem surface shared by CLI status reporting and
 * sandbox workspace validation.
 *
 * The production composition root adapts Node's filesystem module. Tests supply
 * path-keyed fakes, so service tests never inspect or modify the real machine.
 */
export type CliFileSystem = {
  pathExists(filePath: string): boolean;
  getFileStats(filePath: string): { size: number; modifiedAt: Date };
};

/**
 * Mutable environment view owned by the CLI application.
 *
 * CLI options update this object before the server starts. Production passes
 * `process.env`; tests pass a plain record to verify option precedence without
 * changing process-wide environment state.
 */
export type CliEnvironment = Record<string, string | undefined>;

/**
 * Package metadata displayed by CLI help, status, version, and update commands.
 *
 * The composition root reads this once from the application package file and
 * injects only the fields the service needs.
 */
export type CliPackageMetadata = {
  version: string;
  homepage?: string;
  bugsUrl?: string;
};

/**
 * Executable CLI application returned by the CLI composition root.
 *
 * The thin executable entrypoint passes `process.argv` arguments to `run` and
 * copies the returned code to `process.exitCode`. Tests invoke the same method
 * directly with isolated dependencies.
 */
export type CliApplication = {
  run(argumentsList: string[]): Promise<number>;
};

/**
 * Sandbox command service consumed by the top-level CLI command dispatcher.
 *
 * Keeping this behind one required dependency lets CLI tests use a tiny fake,
 * while focused Sandbox tests exercise subprocess and filesystem behavior with
 * their own handwritten adapters.
 */
export type SandboxCommandService = {
  execute(argumentsList: string[]): Promise<number>;
};

// ---------------------------
//----------------- DIAGNOSTICS MODULE CONTRACTS ------------

/**
 * Why one chat run stopped.
 *
 * This is the field that tells a "the session just died" report apart from a
 * "the user pressed stop" report. The engine's own transcript on disk records
 * only that its turn was interrupted — it cannot say who interrupted it — so
 * without this the two are indistinguishable after the fact.
 *
 * - `engine_completed`: the runtime streamed its own terminal `complete` with
 *   exit code 0.
 * - `engine_failed`: the runtime ended with a non-zero exit code, or reported
 *   an error before it ended.
 * - `client_abort`: a browser sent `chat.abort` (the stop button, or the
 *   global Escape key).
 * - `superseded`: a new turn (a scheduled message) deliberately cancelled the
 *   run that was still in progress.
 * - `dispatch_failed`: the dispatch threw before any engine `complete`
 *   arrived, so the terminal event was synthesized on the runtime's behalf.
 */
export type RunOutcomeReason =
  | 'engine_completed'
  | 'engine_failed'
  | 'client_abort'
  | 'superseded'
  | 'dispatch_failed';

/**
 * What the diagnostics module records when a run ends, and what the
 * diagnostics route hands back.
 *
 * Deliberately free of message content: identifiers, timings and counters
 * only, so the log can be exported from the UI and attached to a bug report
 * without leaking a conversation.
 */
export type RunOutcome = {
  sessionId: string;
  provider: LLMProvider;
  reason: RunOutcomeReason;
  exitCode: number;
  startedAtIso: string;
  endedAtIso: string;
  durationMs: number;
  /** How many live events the run emitted, as a rough measure of its size. */
  eventCount: number;
  /** The session's sequence watermark when the run ended. */
  lastSeq: number;
};

// ---------------------------
//----------------- SYSTEM SELF-UPDATE ------------
/**
 * The self-update contract lives in `shared/protocol/system-update.ts` so the
 * status route and the version UI read one definition. Used by the system
 * module's service, module wiring, and routes.
 */
export type {
  SystemUpdateCommit,
  SystemUpdateJob,
  SystemUpdateMode,
  SystemUpdateRefusal,
  SystemUpdateStatus,
  SystemUpdateUnsupportedReason } from '../../shared/protocol/system-update.js';

//----------------- ASYNC TASK CONTINUATION TYPES ------------

/**
 * Execution status of an asynchronous local task.
 */
export type AsyncTaskExecutionStatus =
  | 'registered'
  | 'running'
  | 'completed'
  | 'failed'
  | 'cancelled';

/**
 * Delivery lifecycle status for a task continuation notification event.
 */
export type TaskContinuationEventStatus =
  | 'pending'
  | 'claimed'
  | 'sending'
  | 'accepted'
  | 'delivered'
  | 'reply_failed'
  | 'uncertain'
  | 'needs_review'
  | 'cancelled';

/**
 * Database record representing an asynchronous task.
 */
export type AsyncTaskRecord = {
  task_id: string;
  user_id: number;
  session_id: string;
  run_id: string | null;
  provider_thread_id: string | null;
  session_project_path: string | null;
  working_directory: string | null;
  sandbox_policy_type: 'workspaceWrite' | 'dangerFullAccess' | null;
  network_access: number | null;
  approval_policy: 'never' | 'on-request' | null;
  title: string;
  command: string | null;
  registration_key: string | null;
  auto_notify: number;
  notification_cancelled_at: string | null;
  notification_cancelled_reason: string | null;
  status: AsyncTaskExecutionStatus;
  exit_code: number | null;
  result_digest: string | null;
  result_path: string | null;
  result_summary: string | null;
  result_json: string | null;
  last_error: string | null;
  token_hash: string;
  token_expires_at: string | null;
  created_at: string;
  updated_at: string;
};

/**
 * Database record representing a continuation outbox event.
 */
export type TaskContinuationEventRecord = {
  event_id: string;
  task_id: string;
  session_id: string;
  status: TaskContinuationEventStatus;
  attempts: number;
  lease_owner: string | null;
  lease_expires_at: string | null;
  lease_expires_at_ms: number | null;
  last_attempt_at: string | null;
  engine_turn_id: string | null;
  host_run_id: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

/** Trusted per-run permissions and identity used by the host task bridge. */
export type TaskRunCapabilityContext = {
  userId: number;
  sessionId: string;
  runId: string;
  providerThreadId: string | null;
  sessionProjectPath: string;
  cwd: string;
  sandboxPolicy: {
    type: 'workspaceWrite' | 'dangerFullAccess';
    networkAccess: boolean;
  };
  approvalPolicy: 'never' | 'on-request';
};

/** Authenticated ownership boundary for task management requests. */
export type TaskAccessScope = {
  userId: number;
  sessionId?: string;
};

/** Result of checking the task's original owner, workspace, provider and runtime state. */
export type TaskContinuationTargetCheck =
  | { outcome: 'ready' }
  | { outcome: 'busy'; reason: string }
  | { outcome: 'invalid'; reason: string };

/**
 * History is evidence, not a delivery guess. `found: false` means the checker
 * cannot prove a result, so callers must not blindly resend. `inProgress` keeps
 * an accepted turn under observation; `paused` means the original target is archived.
 */
export type TaskContinuationHistoryCheck = {
  found: boolean;
  engineTurnId?: string | null;
  status?: 'completed' | 'failed' | 'interrupted' | 'inProgress' | 'paused';
};

export type TaskHistoryChecker = (eventId: string) => Promise<TaskContinuationHistoryCheck>;

/**
 * Input for registering a new async task.
 */
export type RegisterAsyncTaskInput = {
  taskId: string;
  userId: number;
  sessionId: string;
  runId?: string | null;
  providerThreadId?: string | null;
  sessionProjectPath?: string | null;
  workingDirectory?: string | null;
  sandboxPolicyType?: 'workspaceWrite' | 'dangerFullAccess' | null;
  networkAccess?: boolean | null;
  approvalPolicy?: 'never' | 'on-request' | null;
  title: string;
  command?: string | null;
  registrationKey?: string | null;
  autoNotify?: boolean;
  tokenHash: string;
  tokenExpiresAt?: string | null;
};

/**
 * Input for completing an async task and writing to transactional outbox.
 */
export type RecordTaskCompletionInput = {
  taskId: string;
  status: 'completed' | 'failed' | 'cancelled';
  exitCode?: number | null;
  resultDigest: string;
  resultPath?: string | null;
  resultSummary?: string | null;
  resultJson?: string | null;
};

/**
 * Result of completing a task.
 */
export type RecordTaskCompletionResult = {
  taskId: string;
  eventId: string | null;
  status: AsyncTaskExecutionStatus;
  isDuplicate: boolean;
};

/**
 * Parameters for claiming a pending continuation event.
 */
export type ClaimPendingEventInput = {
  leaseOwner: string;
  leaseDurationMs: number;
  /** Injected by deterministic lease tests; production callers should omit it. */
  nowMs?: number;
};

// ---------------------------
//----------------- CHAT DRAFT QUEUE TYPES ------------
/**
 * A chat message queued to be sent when its session is next idle, in the shape
 * the composer submits it and `session_drafts.queued_message` stores it.
 *
 * `content` is the message text, `attachments` the JSON-safe descriptors
 * returned by POST /api/assets/files, and `options` the composer's send options
 * (model, effort, permission mode, ...) captured when it was queued. A session
 * has at most one: a message queued while another is waiting is merged into it
 * by the drafts repository. The User module accepts it, the Database module
 * stores and merges it, and the Scheduled Messages dispatcher sends it (read
 * through `readQueuedChatMessage`).
 */
export type QueuedChatMessage = {
  content: string;
  options?: Record<string, unknown>;
  attachments: unknown[];
};

//----------------- SIGNED IMAGE MEDIA ------------
/** 媒体服务、HTTP 路由和前端共用的持久图片引用。 */
export type { SignedMediaSource, SignedMediaRequest, SignedMediaResult } from '../../shared/protocol/signedMedia.js';
export type { PathExistenceRequest, PathExistenceResult } from '../../shared/protocol/pathExistence.js';

/** 规范化图片元数据；来源经过 realpath 和文件边界校验，检查阶段不创建传输流。 */
export type SignedMediaFile = {
  source: SignedMediaSource;
  contentType: string;
  etag: string;
  size: number;
};

/** `openMedia` 的可选字节区间（闭区间）；省略 `start` 表示从文件头读，省略 `end` 表示读到文件尾。 */
export type SignedMediaRange = { start?: number; end?: number };

/** 媒体服务依赖，由生产装配或文件及账号测试适配器提供；时间单位为 Unix 秒。 */
export type SignedMediaDependencies = {
  secret: string;
  now?: () => number;
  userExists: (id: string) => boolean | Promise<boolean>;
  resolveMedia: (source: SignedMediaSource, download?: boolean) => Promise<SignedMediaFile>;
  openMedia: (file: SignedMediaFile, range?: SignedMediaRange) => Promise<Readable>;
};

// ---------------------------
//----------------- SESSION STORAGE CLEANUP ------------
/**
 * Outcome of one engine-owned batch purge, by native session id. `deleted` is
 * the only group whose application rows may be removed: `kept` sessions stay
 * for a later pass and `failed` ones stay untouched.
 */
export type SessionPurgeResult = {
  deleted: { sessionId: string; bytes: number }[];
  kept: { sessionId: string; reason: 'running' | 'referenced' }[];
  failed: { sessionId?: string; code: string }[];
};

//----------------- PROVIDER ENGINE TURNS ------------
/**
 * One turn a provider engine is running on a session with no CloudCLI run
 * behind it — the report turn a background task's notification wakes, or the
 * turn the engine keeps working on after its run ended.
 *
 * The id is the provider-native one: the running-sessions poll resolves it to
 * the app session row before listing it. These turns cannot be interrupted
 * through `abort`, which addresses a run, so they are reported as reported
 * work rather than as a stoppable turn.
 */
export type ActiveEngineTurn = {
  /** The provider-native session id the turn runs on. */
  engineSessionId: string;
  /** When the engine announced the turn started (epoch ms). */
  startedAt: number;
};

//----------------- SIDE QUESTION RUNTIME TYPES ------------
/**
 * Request payload for asking a side question on the provider runtime.
 *
 * `appSessionId` is the user-facing session being asked about; `providerSessionId`
 * is the provider's own native session id needed for context (or null). `projectPath`
 * is the working directory for read-only tools. `model` is what the client asked for.
 */
export type SideQuestionRequest = {
  appSessionId: string;
  providerSessionId: string | null;
  projectPath: string | null;
  question: string;
  /** What the client asked for. */
  model: string | null;
  signal: AbortSignal;
};

/**
 * Output callback for receiving streamed text of a side question answer.
 *
 * Implementations call `delta(text)` each time a piece of the answer arrives.
 */
export type SideQuestionSink = { delta(text: string): void };

/**
 * Result of asking a side question on the provider runtime.
 *
 * `status: 'done'` carries the complete final answer; `status: 'error'` carries
 * what text was delivered before failure plus the error message.
 */
export type SideQuestionOutcome =
  | { status: 'done'; answer: string }
  | { status: 'error'; error: string; answer: string };

/**
 * Side-question capability of a provider runtime.
 *
 * The service layer calls this method on the runtime to ask a question on the
 * side while a session is active, using whatever path the provider's own
 * runtime implements. It never rejects: all failures are returned as error
 * outcomes.
 */
export type SideQuestionRuntime = {
  askSideQuestion(provider: LLMProvider, request: SideQuestionRequest, sink: SideQuestionSink): Promise<SideQuestionOutcome>;
};

/**
 * The one place a side question's mutable state lives.
 *
 * It holds `SideQuestion` objects directly, so the service, the history
 * route and the websocket handler all read and write the same object and no
 * row-to-wire mapping is needed. Side questions are deliberately in memory
 * only: a CloudCLI restart is a clean slate, and `createdAt`/`finishedAt` are
 * ISO strings, not database timestamps. Used by
 * `server/modules/providers/services/side-questions.store.ts` (the only
 * implementation) and `side-questions.service.ts` (the only consumer).
 */
export type InMemorySideQuestionsStore = {
  /** Inserts a fresh question as `running` and returns it. */
  create(input: {
    id: string;
    sessionId: string;
    question: string;
    model: string | null;
  }): SideQuestion;
  /** The whole question, whatever its status, or null once deleted. */
  getById(id: string): SideQuestion | null;
  /** Appends streamed text to the answer; a no-op once deleted. */
  appendAnswer(id: string, text: string): void;
  /** Settles a running question; a no-op once deleted. */
  finish(id: string, outcome: SideQuestionOutcome): void;
  /** The session's questions, oldest first. */
  listForSession(sessionId: string): SideQuestion[];
  /** Deletes one question of one session. Reports whether anything went. */
  delete(sessionId: string, id: string): boolean;
};

// ---------------------------
//----------------- UNIFIED TASK EXECUTION ------------

/** Lifecycle shared by tasks and attempts. Terminal state alone does not prove the Worker stopped. */
export type ExecutionTaskState =
  | 'queued'
  | 'preparing'
  | 'running'
  | 'waiting_approval'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

/** Transport identity used to scope execution requests and their idempotency keys. */
export type ExecutionCallerType = 'external' | 'session' | 'ui';

/** Selects an isolated Git worktree or the caller’s existing directory. */
export type ExecutionWorkspaceMode = 'worktree' | 'inplace';

/** Controls per-run, aggregated batch or disabled coordinator notifications. */
export type ExecutionNotifyMode = 'each' | 'batch' | 'none';

/** Identifies how an attempt began. Manual chat uses the existing Worker session. */
export type ExecutionRunTrigger = 'dispatch' | 'continue' | 'manual_chat';

/** Outbox delivery state. Uncertain delivery requires review before retry. */
export type ExecutionCallbackStatus =
  | 'acknowledged'
  | 'pending'
  | 'claimed'
  | 'sending'
  | 'delivered'
  | 'reply_failed'
  | 'cancelled'
  | 'needs_review';

/** Persisted task and latest attempt pointer. Keep SQLite flags numeric and check principal ownership before exposing it. */
export type ExecutionTaskRow = {
  prompt_preview?: string;
  task_id: string;
  principal_key: string;
  request_id: string;
  request_fingerprint: string;
  user_id: number | null;
  caller_type: ExecutionCallerType;
  coordinator_session_id: string | null;
  parent_task_id: string | null;
  batch_id: string | null;
  depth: number;
  project_path: string;
  workspace_mode: ExecutionWorkspaceMode;
  cwd: string;
  worktree_path: string | null;
  worktree_branch: string | null;
  base_branch: string | null;
  base_commit_sha: string | null;
  worktree_created: number;
  worktree_cleaned_at: string | null;
  provider: string;
  model: string;
  effort: string | null;
  permission_mode: string;
  worker_session_id: string | null;
  notify_mode: ExecutionNotifyMode;
  timeout_sec: number | null;
  state: ExecutionTaskState;
  stop_confirmed: number;
  current_run_id: string | null;
  last_head_commit_sha: string | null;
  summary_json: string | null;
  error: string | null;
  created_at: string;
  started_at: string | null;
  ended_at: string | null;
  updated_at: string;
};

/** One attempt with a unique request fingerprint, event file and settlement fields. */
export type ExecutionRunRow = {
  run_id: string;
  task_id: string;
  principal_key: string;
  request_id: string;
  request_fingerprint: string;
  trigger: ExecutionRunTrigger;
  attempt_no: number;
  prompt: string;
  state: ExecutionTaskState;
  stop_confirmed: number;
  response_preview: string;
  events_path: string;
  error: string | null;
  started_at: string;
  ended_at: string | null;
};

/** Coordinator outbox entry. Nullable task and run identifiers allow batch summaries. */
export type ExecutionCallbackRow = {
  callback_id: string;
  task_id: string | null;
  run_id: string | null;
  batch_id: string | null;
  coordinator_session_id: string;
  payload_json: string;
  status: ExecutionCallbackStatus;
  attempts: number;
  lease_owner: string | null;
  lease_expires_at_ms: number | null;
  coalesced_into_id: string | null;
  host_run_id: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
};

/** Provider outcome. Failed turns may have a confirmed stop, so check stopped separately. */
export type KernelLaunchResult = {
  success: boolean;
  stopped: boolean;
  cancelled?: boolean;
  error?: string;
};

/** Process-group controls retained until worktree initialization has definitely stopped. */
export type WorktreePostCreateHandle = {
  done: Promise<{ ok: boolean; stopped: boolean; skipped?: boolean; error?: string; outputTail?: string }>;
  cancel(): Promise<{ stopped: boolean }>;
  /**
   * Fresh termination attempt: `cancel()` memoizes its first verdict, so a
   * later caller (post-hoc stop confirmation) must re-check the group and
   * kill it again instead of replaying a stale `stopped: false`.
   */
  terminate(): Promise<{ stopped: boolean }>;
};

/** Resolved caller identity derived strictly from transport credentials. Never accept it from task parameters. */
export type ExecutionCaller = {
  principalKey: string;
  callerType: ExecutionCallerType;
  userId: number | null;
  coordinatorSessionId?: string | null;
  coordinatorPermissionMode?: string | null;
  projectPath?: string | null;
  depth?: number;
  /** Optional root directory whitelist (used for external Bearer callers). */
  allowedRoots?: string[];
};

/** Worker access levels validated by the execution settings schema before dispatch. */
export type WorkerPermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions';

// ---------------------------
//----------------- MULTI-INSTANCE BOT & MEMORY TYPES ------------
/**
 * Lifecycle state of a project-scoped Bot instance (an Agent with persona, workbench, and memory).
 *
 * - `active`: available for manual turns, enabled scheduled runs, and `/mcp/bots` tool calls.
 * - `archived`: soft-deleted from the active UI list; scheduled jobs are disabled and history,
 *   workbench, and memory ledger remain read-only until restored.
 */
export type BotStatus = 'active' | 'archived';

/**
 * Fixed-size short-term working memory (L1) persisted per Bot in `bots.working_state_json`.
 *
 * Serialized UTF-8 JSON is strictly capped at 2048 bytes by `bots.service.ts` so every
 * wake-up or tool read stays bounded.
 */
export type BotWorkingState = {
  activeGoals: string[];
  blockers: string[];
  nextWakeupNote: string;
};

/**
 * Raw SQLite row shape for the `bots` control-plane table in `auth.db`.
 *
 * Callers outside the database layer should generally consume `BotRecord`, which parses
 * `working_state_json` into a validated `BotWorkingState`.
 */
export type BotRow = {
  bot_id: string;
  project_path: string;
  slug: string;
  name: string;
  avatar: string | null;
  status: BotStatus;
  default_provider: BotCoordinatorProvider;
  default_model: string | null;
  default_effort: string | null;
  permission_mode: string;
  soul_prompt: string;
  working_state_json: string;
  created_at: string;
  updated_at: string;
};

/**
 * Application-level Bot entity with parsed L1 working state and normalized timestamps.
 *
 * Shared across the `bots` service, REST/MCP adapters, and session/context services.
 */
export type BotRecord = {
  botId: string;
  projectPath: string;
  slug: string;
  name: string;
  avatar: string | null;
  status: BotStatus;
  defaultProvider: BotCoordinatorProvider;
  defaultModel: string | null;
  defaultEffort: string | null;
  permissionMode: string;
  soulPrompt: string;
  workingState: BotWorkingState;
  /** Non-null when synchronizing `<workspace>/AGENTS.md` or `.bot/STATE.md` encountered an I/O error. */
  workspaceSyncError?: string | null;
  createdAt: string;
  updatedAt: string;
};

/** Bot runtime schedules one title per session and cancels pending work on invalidation or shutdown. */
export type BotTitleGenerator = {
  scheduleTitleGeneration(input: {
    sessionId: string;
    bot: BotRecord;
    userPrompt: string;
  }): void;
  cancel(sessionId: string): void;
  shutdown(): void;
};

/**
 * Retention tier of a long-term Bot memory record in `ledger.jsonl`.
 *
 * - `episodic` (L2): session-scoped observations and situational progress.
 * - `semantic` (L3): durable project rules, decisions, and user preferences.
 */
export type BotMemoryTier = 'episodic' | 'semantic';

/**
 * Classification tag attached to each long-term Bot memory record.
 *
 * Used for recall filtering and UI review; memory records provide reference context only
 * and never grant tool or execution permissions.
 */
export type BotMemoryCategory =
  | 'observation'
  | 'experience'
  | 'decision'
  | 'preference';

/**
 * Append-only ledger event operation kind.
 *
 * - `upsert`: records a new memory entry and optionally supersedes an older entry atomically.
 * - `invalidate`: marks an existing memory entry (`targetRecordId`) as permanently invalidated.
 */
export type BotMemoryLedgerOp = 'upsert' | 'invalidate';

/** Origin channel recorded for each append-only Bot memory ledger event. */
export type BotMemorySourceType =
  | 'user_direct'
  | 'mcp_agent'
  | 'auto_consolidator'
  | 'dream'
  | 'workspace_edit'
  | 'agenda_resolution'
  | 'candidate_promotion'
  | 'undo';

/** Trust classification attached to a Bot memory record for poisoning defense and UI display. */
export type BotMemoryTrustLevel = 'verified' | 'inferred' | 'untrusted_fallback';

/**
 * Single append-only JSONL event stored in `<workspace>/.bot/ledger.jsonl`.
 *
 * `opId` acts as the idempotency key for crash/retry deduplication. Replacing an older
 * memory uses a single `upsert` event carrying `supersedesRecordId` so creation and
 * invalidation are atomic on disk and during replay.
 */
export type BotMemoryLedgerRecord = {
  /** Idempotency key per ledger event for retry deduplication across crash/replay. */
  opId: string;
  recordId: string;
  botId: string;
  op: BotMemoryLedgerOp;
  tier: BotMemoryTier;
  category: BotMemoryCategory;
  content: string;
  importance: 1 | 2 | 3 | 4 | 5;
  tags: string[];
  /** Automatically stamped by server from the active session (clickable in UI for audit). */
  sourceSessionId?: string;
  /** Optional trigger condition / applicability note for semantic rules. */
  whenCondition?: string;
  /** Optional objective reference (command/test/commit note) for human review. */
  evidenceNote?: string;
  /** Origin channel that wrote this event. Absent on legacy records. */
  sourceType?: BotMemorySourceType;
  /** Actor identifier (e.g. `user:1`, `system:consolidator`, `workspace:md`). */
  principal?: string;
  /** Trust classification governing automatic retention and UI review cues. */
  trustLevel?: BotMemoryTrustLevel;
  /** Present on `upsert` when replacing/correcting an older memory atomically. */
  supersedesRecordId?: string;
  /** Present on `invalidate` to identify the invalidated memory record. */
  targetRecordId?: string;
  recordedAtMs: number;
};

/**
 * Ranked active memory item returned by workspace memory recall (`.bot/index.db` + external providers).
 *
 * Invalidated or superseded records must never appear in recall hits.
 */
export type BotMemoryRecallHit = {
  recordId: string;
  tier: BotMemoryTier;
  category: BotMemoryCategory;
  content: string;
  importance: number;
  score: number;
  sourceSessionId?: string;
  whenCondition?: string;
  evidenceNote?: string;
  recordedAtMs: number;
};

/**
 * Snapshot of a Bot memory record for UI inspection and audit listings, including invalidation state.
 */
export type BotMemoryInspectRecord = {
  recordId: string;
  botId: string;
  tier: BotMemoryTier;
  category: BotMemoryCategory;
  content: string;
  importance: number;
  tags: string[];
  sourceSessionId?: string;
  whenCondition?: string;
  evidenceNote?: string;
  lastOpId?: string;
  sourceType?: BotMemorySourceType;
  principal?: string;
  trustLevel?: BotMemoryTrustLevel;
  supersedesRecordId?: string;
  invalidated: boolean;
  invalidatedAtMs?: number;
  recordedAtMs: number;
  /** Number of times this ledger record was returned by recall (persisted in `.bot/memory-stats.json`). */
  recallCount?: number;
  /** Timestamp (ms) when this ledger record was last returned by recall. */
  lastRecalledAtMs?: number;
};

/**
 * Staged long-term memory candidate persisted in `<workspace>/.bot/memory-candidates.json`
 * while awaiting cross-session rehearsal (`seenCount >= 2`), dreaming distillation, or manual promotion.
 */
export type BotMemoryCandidateRecord = {
  id: string;
  content: string;
  category: BotMemoryCategory;
  importance: 1 | 2 | 3 | 4 | 5;
  tags: string[];
  sourceType: BotMemorySourceType;
  sourceSessionId?: string;
  /** Distinct session IDs where this candidate was observed (cross-session rehearsal signal). */
  sessionIds: string[];
  evidenceNote?: string;
  seenCount: number;
  firstSeenAtMs: number;
  lastSeenAtMs: number;
  /** Epoch ms after which an unpromoted candidate expires automatically. */
  expiresAtMs: number;
};

/** Recently rejected/undone memory sample fed back to consolidation and dreaming prompts as a negative example. */
export type BotMemoryNegativeExample = {
  content: string;
  category: BotMemoryCategory;
  sourceType?: BotMemorySourceType;
  rejectedAtMs: number;
};

/** Result of append-only compensation performed by `POST /api/bots/:botId/memory/ops/:opId/undo`. */
export type UndoBotMemoryOpResult = {
  undoOpId: string;
  targetOpId: string;
  action: 'invalidated_upsert' | 'reverted_supersede' | 'restored_invalidated';
  restoredRecordId?: string;
  invalidatedRecordId?: string;
  deduplicated: boolean;
};

// ---------------------------
//----------------- BOT MEMORY INDEX AND PROVIDERS ------------

/**
 * Pluggable text embedding provider used for hybrid FTS5 + vector RRF recall.
 * Works with local Ollama / oMLX or cloud OpenAI-compatible embedding endpoints.
 */
export type BotEmbeddingProvider = {
  readonly modelId: string;
  embed(texts: string[], signal?: AbortSignal): Promise<number[][]>;
};

/**
 * Read-only document slice returned by `BotExternalMemoryProvider.readDocument`.
 * Consumed by `markdown-hybrid-index.service.ts`, `bot-memory-manager.service.ts`, and `/mcp/bots`.
 */
export type BotExternalDocumentReadResult = {
  uri: string;
  title?: string;
  content: string;
  fromLine: number;
  returnedLines: number;
  truncated: boolean;
};

/**
 * Pluggable third-party memory backend contract (e.g. QMD).
 * Local Markdown files and ledger always remain the primary source of truth.
 */
export type BotExternalMemoryProvider = {
  readonly id: string;
  /** Optional per-provider recall sub-timeout (ms) honored by `BotMemoryManager.recall()`. */
  readonly recallTimeoutMs?: number;
  recall(
    input: {
      botId: string;
      projectPath: string | null;
      query: string;
      tiers?: BotMemoryTier[];
      categories?: BotMemoryCategory[];
      limit: number;
      nowMs: number;
    },
    signal?: AbortSignal,
  ): Promise<BotMemoryRecallHit[]>;
  /**
   * Optionally reads a document identified by an external URI (e.g. `qmd://<collection>/<relPath>`).
   * Return null for URIs owned by another provider or for missing documents. Validate owned URIs before reading.
   */
  readDocument?(
    input: {
      uri: string;
      projectPath: string | null;
      fromLine?: number;
      maxLines?: number;
      maxChars?: number;
    },
    signal?: AbortSignal,
  ): Promise<BotExternalDocumentReadResult | null>;
  retain?(
    input: {
      botId: string;
      projectPath: string | null;
      record: BotMemoryLedgerRecord;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  invalidate?(
    input: {
      botId: string;
      projectPath: string | null;
      targetRecordId: string;
      opId: string;
    },
    signal?: AbortSignal,
  ): Promise<void>;
  close?(botId?: string): void;
};

/** Counts files and chunks processed by a workspace sync, including full rebuilds. */
export type WorkspaceMarkdownIndexSyncResult = {
  indexedFiles: number;
  removedFiles: number;
  totalChunks: number;
  embeddedChunks: number;
  rebuilt: boolean;
};

/** Filters and optional precomputed query vector used by both ledger and Markdown recall. */
export type WorkspaceMarkdownRecallInput = {
  projectPath: string;
  query: string;
  tiers?: BotMemoryTier[];
  categories?: BotMemoryCategory[];
  limit?: number;
  nowMs?: number;
  precomputedQueryVector?: number[] | null;
};

/** Filters and pagination for inspecting ledger records, including optional invalidated entries. */
export type WorkspaceLedgerListOptions = {
  query?: string;
  includeInvalidated?: boolean;
  tiers?: BotMemoryTier[];
  categories?: BotMemoryCategory[];
  limit?: number;
  offset?: number;
};

/** Committed ledger records and their corresponding byte offset for atomic index rebuilds. */
export type WorkspaceLedgerRebuildInput = {
  records: BotMemoryLedgerRecord[];
  finalByteOffset: number;
};

/** Workspace index contract used by Bot memory management for ledger replay, recall and reconciliation. */
export type BotWorkspaceMarkdownIndex = {
  needsRebuild(projectPath: string): Promise<boolean>;
  getAppliedOffset(projectPath: string): Promise<number>;
  getAppliedOp(projectPath: string, opId: string): Promise<BotMemoryLedgerRecord | null>;
  /** Looks up a single indexed memory record (active or invalidated) by `recordId` without taking the write queue. */
  getRecordById?(projectPath: string, recordId: string): Promise<BotMemoryInspectRecord | null>;
  getReconciledMemorySha256(projectPath: string): Promise<string | null>;
  setReconciledMemorySha256(projectPath: string, sha256: string): Promise<void>;
  getReconciledMemoryIds(projectPath: string): Promise<string[] | null>;
  setReconciledMemoryIds(projectPath: string, recordIds: readonly string[]): Promise<void>;
  getInvalidatedRecordIds?(
    projectPath: string,
    candidateIds: readonly string[],
  ): Promise<Set<string>>;
  applyCommittedBatch(
    projectPath: string,
    records: BotMemoryLedgerRecord[],
    nextByteOffset: number,
  ): Promise<{ appliedCount: number; skippedDuplicateCount: number }>;
  embedQuery?(query: string): Promise<number[] | null>;
  recallLedger(input: WorkspaceMarkdownRecallInput): Promise<BotMemoryRecallHit[]>;
  listLedgerRecords(
    projectPath: string,
    options?: WorkspaceLedgerListOptions,
  ): Promise<{ records: BotMemoryInspectRecord[]; total: number }>;
  syncWorkspace(projectPath: string): Promise<WorkspaceMarkdownIndexSyncResult>;
  rebuildWorkspace(
    projectPath: string,
    ledger?: WorkspaceLedgerRebuildInput,
  ): Promise<{
    indexedFiles: number;
    totalChunks: number;
    embeddedChunks: number;
    indexedLedgerCount: number;
  }>;
  recallWorkspace(input: WorkspaceMarkdownRecallInput): Promise<BotMemoryRecallHit[]>;
  close(projectPath?: string): void;
};

// ---------------------------

/**
 * A server-injected, per-session dynamic MCP server descriptor handed to a
 * provider runtime without mutating any engine's global user MCP configuration.
 * Consumed by `bots`, `websocket`, and Coordinator `providers` (ZCode, Claude, Codex, Antigravity, OpenCode).
 */
export type SessionDynamicMcpServer =
  | {
      type: 'stdio';
      name: string;
      command: string;
      args: string[];
      cwd?: string;
      env?: Record<string, string>;
      isolation?: string;
      alwaysLoad?: boolean;
    }
  | {
      type: 'http';
      name: string;
      url: string;
      headers?: Record<string, string>;
      isolation?: string;
      alwaysLoad?: boolean;
    };

/** Entry channel driving one Bot turn, tracked by `botRunRegistry`. */
export type BotRunSource = 'interactive' | 'scheduled' | 'callback' | 'im';

/** Verified identity resolved from a per-session Bot MCP opaque Bearer token. */
export type BotSessionTokenClaims = {
  botId: string;
  sessionId: string;
  generation: number;
};

/**
 * Partial patch accepted by `botsService.patchWorkingState`, `bot_state_patch` MCP,
 * REST working-state updates, and background consolidation plans.
 */
export type PatchBotWorkingStateInput = {
  activeGoals?: string[];
  blockers?: string[];
  nextWakeupNote?: string;
};

// ---------------------------

//----------------- BOT CONSOLIDATION CONTRACTS ------------
/** Lifecycle boundary that triggered background memory consolidation for a Bot session. */
export type BotConsolidationTrigger = 'idle' | 'clear' | 'rotation' | 'compact';

/** Durable semantic fact extracted during background Bot conversation consolidation. */
export type BotConsolidationFact = {
  content: string;
  category: BotMemoryCategory;
  importance?: number;
  tags?: string[];
  /** Trust classification stamped by extractor; `untrusted_fallback` is blocked from `.bot/MEMORY.md`. */
  trustLevel?: BotMemoryTrustLevel;
  /** Optional active `MEMORY.md` ledger `recordId` that this updated fact atomically replaces. */
  supersedesRecordId?: string;
};

/**
 * Validated incremental update plan produced by a Bot consolidation extractor
 * (local Agent JSON output or rule-based fallback).
 */
export type BotConsolidationPlan = {
  episodeSummary: string;
  episodeBullets?: string[];
  statePatch?: PatchBotWorkingStateInput;
  durableFacts?: BotConsolidationFact[];
  /** Active `MEMORY.md` ledger `recordId`s retired without a replacement fact. */
  invalidatedRecordIds?: string[];
};

/**
 * Input snapshot handed to a `BotConsolidationExtractor` for one incremental session delta.
 */
export type BotConsolidationContext = {
  bot: BotRecord;
  sessionId: string;
  trigger: BotConsolidationTrigger;
  messages: NormalizedMessage[];
  alreadyPatchedStateInDelta: boolean;
  /** Summaries of `bot_memory_retain` / `bot_memory_invalidate` calls already made by the foreground Bot in this delta. */
  retainedMemoriesInDelta?: string[];
  /** Summaries of scheduled jobs bound to this Bot so the extractor never copies schedule config or job UUIDs into `MEMORY.md`. */
  scheduledJobsSummary?: string[];
  /** Relevant active semantic ledger memories (including cold-archived records) pre-recalled for deduplication and superseding. */
  recalledMemories?: Array<{
    recordId: string;
    category: BotMemoryCategory;
    importance: number;
    content: string;
  }>;
  /** Recently invalidated/undone user negative examples so extractors avoid repeating rejected noise. */
  negativeExamples?: BotMemoryNegativeExample[];
  /**
   * Whether the extractor may degrade to the rule-based fallback on local Agent errors.
   * `BotAutoConsolidator` sets this to `false` on early `idle` failures so the cursor stays
   * put and retries on the next consolidation cycle instead of losing structured extraction.
   */
  allowFallback?: boolean;
};

/**
 * Pluggable distillation strategy turning an incremental session transcript delta into a
 * structured `BotConsolidationPlan` (or `null` when nothing substantive occurred).
 */
export type BotConsolidationExtractor = (
  context: BotConsolidationContext,
  signal: AbortSignal,
) => Promise<BotConsolidationPlan | null> | BotConsolidationPlan | null;

/**
 * Checkpointed extraction payload persisted before mutating ledger/workbench state
 * so retries across days, triggers, or restarts replay identical `opId` payloads.
 */
export type PersistedPendingConsolidation = {
  baseOpKey: string;
  dateKey: string;
  timestampMs: number;
  trigger: BotConsolidationTrigger;
  plan: BotConsolidationPlan;
  /** Snapshot of the Bot's working state when `plan` was extracted, used for CAS on retry. */
  baselineWorkingState: BotWorkingState;
};

/**
 * Per-session incremental consolidation cursor persisted in
 * `<projectPath>/.bot/consolidation-cursors.json`.
 */
export type PersistedConsolidationCursor = {
  processedCount: number;
  lastMessageKey: string;
  updatedAtMs: number;
  pending?: PersistedPendingConsolidation;
  /** Consecutive deferred `idle` extraction failures against this cursor position. */
  consecutiveFailures?: number;
};

/**
 * Debounced filesystem watcher contract tracking active Bots' workspace Markdown files
 * (`AGENTS.md`, `MEMORY.md`, `.bot/STATE.md`) and notifying connected clients on edits.
 * Shared across `bot-workspace-watcher.service.ts` and `bots-runtime.service.ts`.
 */
export type BotWorkspaceWatcher = {
  watchBot(botId: string, projectPath: string): void;
  unwatchBot(botId: string): void;
  syncAllActiveBots(): void;
  close(): void;
};

// ---------------------------

//----------------- MCP TOOL RESULT NORMALIZATION ------------
/**
 * Canonical MCP tool result shape produced by the backend normalization layer
 * (`codex-thread-items`, `message-unification`, and `chat-session-writer`) so
 * frontend renderers consume one uniform `{ content, isError, toolUseResult }`
 * contract regardless of which engine executed the MCP call.
 */
export type NormalizedMcpToolResult = {
  content: string;
  isError: boolean;
  toolUseResult?: unknown;
};

// ---------------------------

//----------------- ZCODE BACKGROUND BASH WATCHDOG ------------
/**
 * Why the ZCode background Bash watchdog decided to cancel a leaked task.
 * Shared by `zcode-background-bash-watchdog.ts` and `zcode-runtime.provider.ts`.
 */
export type ZcodeBashWatchdogCause = 'max-runtime' | 'stall';

// ---------------------------

//----------------- BOT EMBEDDING SETTINGS ------------
/**
 * Where the active Bot memory embedding configuration currently comes from:
 * - `'ui'`: saved explicitly via the Settings UI (`app_config`) and enabled.
 * - `'disabled'`: explicitly disabled via the Settings UI (overrides any env vars).
 * - `'env'`: no UI override exists; derived from `CLOUDCLI_BOT_EMBEDDING_*` env vars.
 * - `'none'`: neither UI nor env vars configure an embedding endpoint.
 */
export type BotEmbeddingSettingsSource = 'ui' | 'disabled' | 'env' | 'none';

/**
 * Redacted view of the Bot memory embedding configuration returned by
 * `GET /api/bots/settings/embedding` and `PUT/DELETE` mutations.
 * Never exposes the raw API key; shared across `bot-embedding-settings.service.ts`,
 * `bots.routes.ts`, and backend tests.
 */
export type BotEmbeddingSettingsView = {
  enabled: boolean;
  endpointUrl: string;
  model: string;
  timeoutMs: number;
  minVectorCosine: number;
  hasApiKey: boolean;
  apiKeyPreview: string;
  source: BotEmbeddingSettingsSource;
  envConfigured: boolean;
};

/**
 * Mode controlling which engine runs background Bot tasks by default:
 * - `'bot_default'`: follow each Bot's own configured Coordinator provider/model.
 * - `'custom'`: always use the globally configured background provider/model/effort.
 */
export type BotConsolidationEngineMode = 'bot_default' | 'custom';

/**
 * Distinct background LLM task kinds governed by the global Bot background engine settings.
 * Shared across `bot-consolidation-settings.service.ts`, `bot-agent-extractor.service.ts`,
 * `bot-memory-dream.service.ts`, `bot-agenda.service.ts`, `bot-title-generator.service.ts`,
 * and `bots.routes.ts`.
 */
export type BotBackgroundTaskKind = 'consolidation' | 'dream' | 'agenda_check' | 'title_generation';

/**
 * Per-task override mode inside global Bot background engine settings:
 * - `'follow_default'`: inherit the top-level global background engine setting.
 * - `'bot_default'`: always follow each Bot's own foreground engine/model.
 * - `'custom'`: use a task-specific provider/model/effort override.
 */
export type BotBackgroundTaskOverrideMode = 'follow_default' | 'bot_default' | 'custom';

/** Global per-task engine override stored inside `bot_consolidation_settings.overrides`. */
export type BotBackgroundTaskOverride = {
  mode: BotBackgroundTaskOverrideMode;
  provider: BotCoordinatorProvider | null;
  model: string | null;
  effort: string | null;
};

/** Full map of global per-task overrides for all Bot background LLM task kinds. */
export type BotBackgroundTaskOverrides = Record<BotBackgroundTaskKind, BotBackgroundTaskOverride>;

/** Partial input shape accepted for `overrides` in `UpdateBotConsolidationSettingsInput`. */
export type BotBackgroundTaskOverrideInput = {
  mode: BotBackgroundTaskOverrideMode;
  provider?: BotCoordinatorProvider | null;
  model?: string | null;
  effort?: string | null;
};

/**
 * Effective resolved engine/model/effort for a Bot background task, together with which
 * configuration tier produced the resolution.
 */
export type BotResolvedBackgroundEngine = {
  provider: BotCoordinatorProvider;
  model: string | null;
  effort: string | null;
  source: 'bot_custom' | 'global_override' | 'global_default' | 'bot_default';
};

/**
 * Effective global Bot background engine settings returned by
 * `GET /api/bots/settings/consolidation` and `PUT/DELETE` mutations.
 * Shared across `bot-consolidation-settings.service.ts`, `bot-agent-extractor.service.ts`,
 * `bot-memory-dream.service.ts`, `bot-agenda.service.ts`, `bot-title-generator.service.ts`,
 * `bots.routes.ts`, and backend tests.
 */
export type BotConsolidationSettingsView = {
  mode: BotConsolidationEngineMode;
  provider: BotCoordinatorProvider | null;
  model: string | null;
  effort: string | null;
  overrides: BotBackgroundTaskOverrides;
};

/**
 * Typed payload accepted by `updateBotConsolidationSettings` from
 * `PUT /api/bots/settings/consolidation`.
 */
export type UpdateBotConsolidationSettingsInput = {
  mode: BotConsolidationEngineMode;
  provider?: BotCoordinatorProvider | null;
  model?: string | null;
  effort?: string | null;
  overrides?: Partial<Record<BotBackgroundTaskKind, BotBackgroundTaskOverrideInput>>;
};

//----------------- BOT MEMORY DREAMING, AUTOMATION & ACTIVITY ------------

/**
 * Model resolution strategy for per-Bot memory dreaming:
 * - `'follow_consolidation'`: reuse the global background engine (task override or global default).
 * - `'bot_default'`: always use this Bot's own foreground engine/model.
 * - `'custom'`: use a Bot-specific provider/model/effort configured for dreaming.
 */
export type BotDreamModelMode = 'follow_consolidation' | 'bot_default' | 'custom';

/**
 * Model resolution strategy for per-Bot autonomous workbench agenda checks:
 * - `'follow_global'`: reuse the global background engine (task override or global default).
 * - `'bot_default'`: always use this Bot's own foreground engine/model.
 * - `'custom'`: use a Bot-specific provider/model/effort configured for agenda checks.
 */
export type BotAgendaModelMode = 'follow_global' | 'bot_default' | 'custom';

/**
 * Lightweight summary of a scheduled job bound to a Bot, surfaced inside the Bot
 * automation settings tab so users can avoid schedule overlaps with dreaming windows.
 */
export type BotBoundScheduledJobSummary = {
  id: string;
  name: string;
  cronExpression: string;
  timezone: string;
  enabled: boolean;
  lastRunAt: string | null;
  lastStatus: string | null;
};

/**
 * Unified per-Bot automation & memory dreaming settings returned by
 * `GET /api/bots/:botId/automation` and `PUT /api/bots/:botId/automation`.
 * Shared across `bot-agenda.service.ts`, `bot-memory-dream.service.ts`, `bots.routes.ts`,
 * and backend tests.
 */
export type BotAutomationSettingsView = {
  botId: string;
  schedulerEnabled: boolean;
  agendaEnabled: boolean;
  timezone: string;
  quietStart: string;
  quietEnd: string;
  maxDailyChecks: number;
  dailyRuns: number;
  lastCheckAt: number | null;
  agendaModelMode: BotAgendaModelMode;
  agendaProvider: BotCoordinatorProvider | null;
  agendaModel: string | null;
  agendaEffort: string | null;
  resolvedAgendaEngine: BotResolvedBackgroundEngine;
  dreamEnabled: boolean;
  dreamWindowStart: string;
  dreamWindowEnd: string;
  dreamModelMode: BotDreamModelMode;
  dreamProvider: BotCoordinatorProvider | null;
  dreamModel: string | null;
  dreamEffort: string | null;
  resolvedDreamEngine: BotResolvedBackgroundEngine;
  boundJobs: BotBoundScheduledJobSummary[];
};

/**
 * Category of a Bot background activity record surfaced in the Activity timeline.
 * Shared across `bot-activity.store.ts`, `bot-memory-dream.service.ts`,
 * `bot-auto-consolidator.service.ts`, `bot-agenda.service.ts`, `bot-memory-manager.service.ts`,
 * and `bots.routes.ts`.
 */
export type BotActivityType =
  | 'dream'
  | 'consolidation'
  | 'agenda_check'
  | 'title_generation'
  | 'archive'
  | 'scheduled_job';

/** Outcome status recorded for one Bot background activity entry. */
export type BotActivityStatus = 'running' | 'completed' | 'skipped' | 'preempted' | 'failed';

/** Token and cost usage reported by an engine for a background Bot run (`null` when unreported). */
export type BotActivityUsage = {
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  totalTokens?: number | null;
  costUsd?: number | null;
};

/** 7-day rolling usage rollup returned alongside paginated Bot activity entries. */
export type BotActivitySummary = {
  windowDays: number;
  totalRuns: number;
  totalTokens: number;
  totalCostUsd: number;
  byType: Partial<Record<BotActivityType, { runs: number; totalTokens: number; costUsd: number }>>;
};

/**
 * Single structured activity entry stored in `<projectPath>/.bot/activity.jsonl`
 * or synthesized from `scheduled_job_runs` when querying `GET /api/bots/:botId/activity`.
 */
export type BotActivityEntry = {
  id: string;
  botId: string;
  type: BotActivityType;
  status: BotActivityStatus;
  trigger: string;
  atMs: number;
  durationMs?: number | null;
  provider?: string | null;
  model?: string | null;
  summary: string;
  sessionId?: string | null;
  error?: string | null;
  usage?: BotActivityUsage | null;
  details?: Record<string, unknown> | null;
};

/** Paginated response payload returned by `GET /api/bots/:botId/activity`. */
export type BotActivityListResponse = {
  entries: BotActivityEntry[];
  total: number;
  hasMore: boolean;
  summary: BotActivitySummary;
};

/**
 * Read-only, secret-masked status view of the configured QMD provider
 * returned by `GET /api/bots/settings/external-memory`.
 */
export type BotExternalMemoryStatusView = {
  qmd: {
    configured: boolean;
    url: string | null;
    collections: string[];
    searchMode: 'lex' | 'hybrid' | 'deep';
    timeoutMs: number;
    hasApiKey: boolean;
  };
};

/** Result of `POST /api/bots/settings/external-memory/test`. */
export type TestBotExternalMemoryResult = {
  ok: boolean;
  provider: 'qmd' | 'none';
  latencyMs: number;
  hitsCount?: number;
  error?: string;
};

/**
 * Lightweight descriptor for a topic knowledge note stored in `<projectPath>/.bot/knowledge/<slug>.md`.
 * Shared across `bot-workspace.store.ts`, `bot-context.service.ts`, `bot-memory-dream.service.ts`,
 * and `bots.routes.ts`.
 */
export type BotKnowledgeNoteSummary = {
  slug: string;
  relPath: string;
  title: string;
  sizeBytes: number;
  updatedAtMs: number;
};

/**
 * Full contents of a topic knowledge note returned by `GET /api/bots/:botId/knowledge/:slug`.
 * Shared across `bot-workspace.store.ts` and `bot-memory-dream.service.ts`.
 */
export type BotKnowledgeNoteDetail = BotKnowledgeNoteSummary & {
  content: string;
};

/** Trigger source recorded for a Bot memory dreaming run. */
export type BotDreamTrigger = 'auto' | 'manual';

/** Change counters recorded for the most recent completed dreaming run. */
export type BotDreamLastRunStats = {
  coreUpserted: number;
  coreRetired: number;
  knowledgeUpserted: number;
  knowledgeDeleted: number;
  episodesCleaned: number;
  candidatesPromoted?: number;
  candidatesDismissed?: number;
};

/** One old topic note a dreaming run could not delete before an interruption; deleted later only if still unmodified. */
export type BotDreamPendingDeleteNote = {
  slug: string;
  contentSha256: string;
  updatedAtMs: number;
};

/** Reason code explaining why a dreaming plan was gated into human review. */
export type BotDreamProposalRiskReason =
  | 'delete_knowledge_notes'
  | 'high_core_churn'
  | 'bulk_episode_cleanup';

/** Lightweight pending high-risk dream proposal summary exposed on `BotDreamState`. */
export type BotDreamProposalSummary = {
  proposalId: string;
  createdAtMs: number;
  trigger: BotDreamTrigger;
  riskReasons: BotDreamProposalRiskReason[];
  summary: string;
  stats: BotDreamLastRunStats;
  deleteKnowledgeSlugs: string[];
  cleanupEpisodeDateKeys: string[];
  upsertFactsPreview: string[];
  /** Exact existing core memory entries scheduled for retirement so users can inspect before confirming. */
  retireFactsPreview?: Array<{ recordId: string; content: string }>;
  /** Candidate entries scheduled for promotion or distillation during this dream run. */
  promoteCandidatesPreview?: string[];
};

/** Normalized dreaming mutation plan persisted inside `.bot/dream-proposal.json`. */
export type BotDreamProposalPlan = {
  skip: boolean;
  summary: string;
  upsertFacts: Array<{
    content: string;
    category: BotMemoryCategory;
    importance: 4 | 5;
    replacesRecordIds: string[];
  }>;
  retireRecordIds: string[];
  upsertKnowledgeNotes: Array<{ slug: string; content: string }>;
  deleteKnowledgeSlugs: string[];
  cleanupEpisodeDateKeys: string[];
  promoteCandidateIds?: string[];
  dismissCandidateIds?: string[];
};

/** Full persisted high-risk dream proposal saved to `<projectPath>/.bot/dream-proposal.json`. */
export type BotDreamProposal = BotDreamProposalSummary & {
  inputHash: string;
  memorySha256: string | null;
  plan: BotDreamProposalPlan;
};

/**
 * Persisted metadata saved in `<projectPath>/.bot/dream-state.json` for dirty-gating,
 * cooldown enforcement, and surfacing last-dream summaries in the UI.
 */
export type BotDreamState = {
  lastDreamAtMs: number | null;
  lastTrigger: BotDreamTrigger | null;
  lastInputHash: string | null;
  lastSummary: string | null;
  lastStats: BotDreamLastRunStats | null;
  lastBackupDir: string | null;
  lastStatus: 'completed' | 'skipped' | 'failed' | 'pending_review' | null;
  lastError: string | null;
  /** Pending high-risk proposal awaiting explicit confirmation in `BotMemoryPanel`. */
  pendingProposal?: BotDreamProposalSummary | null;
  /** Deferred old topic deletions recorded if a dreaming run is interrupted after ledger mutations start. */
  pendingDeleteSlugs?: BotDreamPendingDeleteNote[];
};

/**
 * Structured outcome returned by `BotMemoryDreamService.runDream()` and
 * `POST /api/bots/:botId/memory/dream`.
 */
export type BotDreamRunResult = {
  status: 'completed' | 'skipped' | 'preempted' | 'failed' | 'pending_review';
  botId: string;
  trigger: BotDreamTrigger;
  summary: string;
  stats: BotDreamLastRunStats;
  backupDir: string | null;
  proposal?: BotDreamProposalSummary | null;
  reason?: string;
  ranAtMs: number;
};

/**
 * Service contract for periodic & on-demand Bot memory dreaming and topic knowledge queries.
 * Consumed by `bots-runtime.service.ts`, `bots.routes.ts`, and tests.
 */
export type BotMemoryDreamService = {
  /** Records foreground activity for a Bot so auto-dreaming waits until the Bot is genuinely idle. */
  noteBotActivity(botId: string): void;
  /** Synchronously aborts any in-flight dreaming run for `botId` so foreground turns never wait. */
  preempt(botId: string): boolean;
  /** Returns true when a dreaming run is currently in flight for `botId`. */
  isDreaming(botId: string): boolean;
  /** Lists a Bot's topic knowledge notes, optional cold archive summary, and dreaming metadata. */
  listKnowledge(botId: string): {
    notes: BotKnowledgeNoteSummary[];
    archiveNote: BotKnowledgeNoteSummary | null;
    dreamState: BotDreamState;
    isDreaming: boolean;
  };
  /** Reads a single topic knowledge note by validated slug (throws 400/404 on invalid/missing). */
  getKnowledgeNote(botId: string, slug: string): BotKnowledgeNoteDetail;
  /** Runs dreaming immediately for a single Bot (`manual` bypasses window/idle/dirty gates). */
  runDream(
    botId: string,
    options?: { trigger?: BotDreamTrigger; applyHighRisk?: boolean },
  ): Promise<BotDreamRunResult>;
  /** Applies a previously saved high-risk dream proposal after verifying workspace freshness. */
  applyDreamProposal?(botId: string, proposalId: string): Promise<BotDreamRunResult>;
  /** Dismisses a pending high-risk dream proposal and records its input fingerprint to prevent immediate re-proposal. */
  dismissDreamProposal?(botId: string, proposalId: string): Promise<{ dismissed: boolean; dreamState: BotDreamState }>;
  /**
   * Called periodically by `bots-runtime.service.ts` scheduler ticks; throttled internally
   * to run at most once per `pollIntervalMs` (default 15m) and launches auto-dreaming for
   * eligible idle Bots inside the configured wall-clock window.
   */
  pollScheduledDreams(): Promise<void>;
  /** Aborts all in-flight dreaming runs during server shutdown. */
  shutdown(): void;
};

// ---------------------------

/**
 * Typed payload accepted by `updateBotEmbeddingSettings` from `PUT /api/bots/settings/embedding`.
 * Omitting `apiKey` preserves any previously stored key; setting `clearApiKey: true` removes it.
 */
export type UpdateBotEmbeddingSettingsInput = {
  enabled: boolean;
  endpointUrl: string;
  model: string;
  apiKey?: string;
  clearApiKey?: boolean;
  timeoutMs?: number;
  minVectorCosine?: number;
};

/**
 * Payload accepted by `testBotEmbeddingConnection` (`POST /api/bots/settings/embedding/test`)
 * to probe an unsaved form draft or the currently persisted API key.
 */
export type TestBotEmbeddingInput = {
  endpointUrl: string;
  model: string;
  apiKey?: string;
  useStoredApiKey?: boolean;
  timeoutMs?: number;
};

/**
 * Result returned by `POST /api/bots/settings/embedding/test` reporting live probe
 * latency, returned vector dimensions, and any human-readable failure reason.
 */
export type TestBotEmbeddingResult = {
  ok: boolean;
  latencyMs: number;
  model: string;
  dimensions?: number;
  error?: string;
};

/**
 * Payload accepted by `fetchBotEmbeddingModels` (`POST /api/bots/settings/embedding/models`)
 * to list models exposed by an OpenAI-compatible embedding host (`/v1/models`).
 */
export type FetchBotEmbeddingModelsInput = {
  endpointUrl: string;
  apiKey?: string;
  useStoredApiKey?: boolean;
  timeoutMs?: number;
};

/**
 * Result returned by `POST /api/bots/settings/embedding/models`.
 */
export type FetchBotEmbeddingModelsResult = {
  models: string[];
  modelsUrl: string;
};

// ---------------------------

//----------------- IM CHANNELS ----------------
/**
 * Verified self-login credentials shared by IM credential storage and the Weixin
 * transport. Never construct from client-submitted identity data, log the token,
 * or expose this object in connection summaries.
 */
export type WeixinCredentials = { accountId: string; ownerId: string; token: string; baseUrl: string };

/** Supported IM platform identifier for Bot IM channel connections (V1: Slack; extensible to Lark/Weixin). */
export type ImPlatform = 'slack' | 'weixin';

/**
 * Resolves the IM platform each given session is bound to through an active IM
 * conversation. Sessions without an active IM conversation are absent from the
 * result, so an absent key means "not an IM session". Registered once at the
 * composition root (`server/index.ts`) against the `im-channels` database and
 * consumed by the providers recent-sessions service and the projects sessions
 * fetch service, which could otherwise not reach `im.db` without a reverse
 * import into `im-channels`.
 */
export type ImSessionPlatformLookup = (sessionIds: string[]) => Map<string, ImPlatform>;

/** Live lifecycle status of one configured IM channel connection. */
export type ImConnectionStatus = 'unconfigured' | 'disconnected' | 'connecting' | 'connected' | 'error' | 'disabled';

/** Remote permission ceiling allowed for IM-triggered Bot turns (V1 strictly excludes `bypassPermissions`). */
export type ImRemotePermissionMode = 'default' | 'acceptEdits';

/** Channel-level group messaging policy for an IM connection (`disabled` in V1a/V1b). */
export type ImGroupMode = 'disabled' | 'allowlist_mention';

/** Authorization scope for an external IM user identity binding. */
export type ImIdentityScope = 'dm_only' | 'dm_and_allowlisted_channels';

/** Conversation topology kind tracked by `im_conversations`. */
export type ImConversationKind = 'dm' | 'channel_thread' | 'group_room';

/** Lifecycle status of an IM-to-Bot session mapping in `im_conversations`. */
export type ImConversationStatus = 'active' | 'invalidated' | 'needs_reconciliation';

/** Durable processing state of an inbound IM message in `im_inbox`. */
export type ImInboxStatus =
  | 'queued'
  | 'awaiting_instruction'
  | 'dispatching'
  | 'running'
  | 'merged'
  | 'superseded'
  | 'completed'
  | 'failed'
  | 'cancelled'
  | 'needs_reconciliation';

/** Durable delivery state of an outbound IM message segment in `im_outbox`. */
export type ImOutboxStatus =
  | 'pending'
  | 'sending'
  | 'sent'
  | 'failed_permanent'
  | 'uncertain'
  | 'cancelled';

/** Normalized inbound message shared by IM transports and the router. Verify its sender before dispatch. */
export type ImInboundEvent = {
  connectionId: string;
  platform: ImPlatform;
  workspaceId: string;
  channelId: string;
  messageTs: string;
  /** Null for top-level DM messages; root thread_ts for thread replies. */
  replyThreadTs: string | null;
  eventId: string | null;
  externalUserId: string;
  text: string;
  /** False when the inbound batch carries only attachments without user text or voice transcript. */
  hasInstruction?: boolean;
  /** True when the inbound batch includes at least one non-image file attachment requiring instructions. */
  hasFileAttachment?: boolean;
  /** Number of normalized attachments persisted for this inbound event. */
  attachmentCount?: number;
  isDM: boolean;
  isSelf: boolean;
  isSystemChange: boolean;
};

/** Model selection mode for an individual IM channel connection. */
export type ImConnectionModelMode = 'bot_default' | 'custom';

/** Internal IM connection shared by the database, router and dispatcher. Map to a masked summary before returning it to clients. */
export type ImConnectionRow = {
  connection_id: string;
  platform: ImPlatform;
  display_name: string;
  external_installation_id: string;
  workspace_id: string;
  bot_id: string;
  enabled: number;
  status: ImConnectionStatus;
  last_error: string | null;
  credential_ref: string;
  credential_mask: string;
  group_mode: ImGroupMode;
  allowed_channel_ids_json: string;
  remote_permission_mode: ImRemotePermissionMode;
  model_mode: ImConnectionModelMode;
  custom_provider: BotCoordinatorProvider | null;
  custom_model: string | null;
  custom_effort: string | null;
  approval_timeout_ms: number;
  max_queue_depth: number;
  inbox_ttl_ms: number;
  config_version: number;
  last_connected_at: string | null;
  last_disconnected_at: string | null;
  created_at: string;
  updated_at: string;
};

/** Persisted inbound IM job shared by the database and dispatcher. Use its original identities for delivery checks. */
export type ImInboxRow = {
  inbox_id: string;
  connection_id: string;
  idempotency_key: string;
  workspace_id: string;
  channel_id: string;
  reply_thread_ts: string | null;
  source_message_ts: string | null;
  external_user_id: string;
  principal_user_id: number;
  canonical_thread_key: string;
  bot_id: string;
  session_id: string | null;
  run_id: string | null;
  prompt_text: string | null;
  allow_slash_passthrough: number;
  /** 0 = plain coalesceable message, 1 = self barrier (command/skill), 2 = sealed tail after a control barrier (e.g. /status). */
  coalesce_barrier: number;
  attachment_count: number;
  status: ImInboxStatus;
  config_version_at_accept: number;
  attempt_count: number;
  lease_expires_at: number | null;
  engine_launched: number;
  dispatch_after: number;
  merged_into_inbox_id: string | null;
  merged_source_keys_json: string | null;
  error_code: string | null;
  error_message: string | null;
  expires_at: number;
  created_at: number;
  updated_at: number;
};

/**
 * Safe public summary of a Bot IM connection returned by `/api/im-channels` routes.
 * Contains only masked credential summaries and never exposes plaintext tokens.
 */
export type ImConnectionSummary = {
  connectionId: string;
  platform: ImPlatform;
  displayName: string;
  externalInstallationId: string;
  workspaceId: string;
  botId: string;
  enabled: boolean;
  status: ImConnectionStatus;
  lastError: string | null;
  credentialRef: string;
  credentialMask: string;
  groupMode: ImGroupMode;
  allowedChannelIds: string[];
  remotePermissionMode: ImRemotePermissionMode;
  modelMode: ImConnectionModelMode;
  customProvider: BotCoordinatorProvider | null;
  customModel: string | null;
  customEffort: string | null;
  approvalTimeoutMs: number;
  maxQueueDepth: number;
  inboxTtlMs: number;
  configVersion: number;
  createdAt: string;
  updatedAt: string;
};

/** Authorized external IM user binding stored in `im_identity_bindings`. */
export type ImIdentityBindingRecord = {
  bindingId: string;
  connectionId: string;
  workspaceId: string;
  externalUserId: string;
  principalUserId: number;
  scope: ImIdentityScope;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

/** Active or invalidated IM conversation slot mapped to a CloudCLI Bot session. */
export type ImConversationRecord = {
  conversationId: string;
  connectionId: string;
  workspaceId: string;
  channelId: string;
  conversationKind: ImConversationKind;
  canonicalThreadKey: string;
  botId: string;
  sessionId: string;
  /** Provider of the currently bound active CloudCLI session, when still present and unarchived. */
  sessionProvider?: LLMProvider | null;
  status: ImConversationStatus;
  createdAt: string;
  updatedAt: string;
};

/** Result returned by testing a configured or draft IM connection (`auth.test`). */
export type ImConnectionTestResult = {
  ok: boolean;
  platform: ImPlatform;
  workspaceId?: string;
  teamName?: string;
  botUserId?: string;
  botId?: string;
  appId?: string;
  error?: string;
};

/** Overall health and auto-connect state of the isolated IM channels subsystem. */
export type ImModuleHealthStatus = {
  status: 'ready' | 'disabled_error' | 'disabled_by_env';
  reason?: string;
  autoConnectEnabled: boolean;
};

/** Admin-reviewable `im_inbox` item stuck in `needs_reconciliation`. */
export type ImInboxIssueRecord = {
  inboxId: string;
  connectionId: string;
  channelId: string;
  externalUserId: string;
  sessionId: string | null;
  runId: string | null;
  status: ImInboxStatus;
  errorCode: string | null;
  errorMessage: string | null;
  createdAt: number;
  updatedAt: number;
};

/** Admin-reviewable `im_outbox` item that failed permanent delivery. */
export type ImOutboxIssueRecord = {
  outboxId: string;
  inboxId: string;
  connectionId: string;
  segmentKey: string;
  channelId: string;
  status: ImOutboxStatus;
  attemptCount: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

/** Counter fields aggregated per minute in memory and flushed hourly into `im_metrics_hourly`. */
export type ImMetricsCounters = {
  inboxAccepted: number;
  inboxMerged: number;
  turnsStarted: number;
  turnsCompleted: number;
  turnsFailed: number;
  supersededTerminal: number;
  supersededRequeued: number;
  coalesceBounced: number;
  fairnessSkipped: number;
  outboxAttempts: number;
  outboxSent: number;
  outboxRateLimited: number;
  outboxRetries: number;
  outboxFailedPermanent: number;
  outboxUncertain: number;
};

/** Hourly delta row persisted in `im_metrics_hourly` keyed by `(hourUtc, connectionId, botId)`. */
export type ImMetricsHourlyDelta = ImMetricsCounters & {
  hourUtc: string;
  connectionId: string;
  botId: string;
};

/** Active `im_inbox` queue depth counts across non-terminal or reconciliation states. */
export type ImInboxQueueSnapshot = {
  queued: number;
  awaitingInstruction: number;
  dispatching: number;
  running: number;
  needsReconciliation: number;
};

/** Active or unresolved `im_outbox` counts requiring monitoring or operator attention. */
export type ImOutboxQueueSnapshot = {
  pending: number;
  sending: number;
  uncertain: number;
  failedPermanent: number;
};

/** Percentile summary computed from bounded in-memory latency samples. Returns nulls when empty. */
export type ImLatencySummary = {
  sampleCount: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
};

/** Sliding-window operational metrics for IM channels over either 1h (60m) or 24h (1440m). */
export type ImWindowMetrics = ImMetricsCounters & {
  windowMinutes: 60 | 1440;
  coalesceRate: number | null;
  outboxRateLimitRate: number | null;
  outboxRetryRate: number | null;
  queueWaitLatency: ImLatencySummary;
  turnDurationLatency: ImLatencySummary;
};

/** Per-connection realtime operational status and queue depth visible to the requesting principal. */
export type ImOpsConnectionSnapshot = {
  connectionId: string;
  botId: string;
  platform: ImPlatform;
  displayName: string;
  enabled: boolean;
  status: ImConnectionStatus;
  transportActive: boolean;
  lastConnectedAt: string | null;
  lastDisconnectedAt: string | null;
  lastError: string | null;
  inbox: ImInboxQueueSnapshot;
  outbox: ImOutboxQueueSnapshot;
};

/** Per-bot aggregated realtime queue depth across visible IM connections. */
export type ImOpsBotSnapshot = {
  botId: string;
  inbox: ImInboxQueueSnapshot;
  outbox: ImOutboxQueueSnapshot;
};

/** Local-only operational snapshot returned as top-level `metrics` by `GET /api/im-channels/health`. */
export type ImOpsMetricsSnapshot = {
  generatedAt: string;
  realtime: {
    inboxTotal: ImInboxQueueSnapshot;
    outboxTotal: ImOutboxQueueSnapshot;
    byConnection: ImOpsConnectionSnapshot[];
    byBot: ImOpsBotSnapshot[];
  };
  windows: {
    '1h': ImWindowMetrics;
    '24h': ImWindowMetrics;
  };
};

// ---------------------------
//----------------- Session work ------------
/** A session with work in progress. Consumer: the providers module's session work tracker. */
export type SessionWork = {
  sessionId: string;
  /** False when the work can have ended without its record being closed yet. */
  certain: boolean;
};

/** Startup interruption metadata used by the database and provider history. */
export type SessionInterruption = {
  id: number;
  /** ISO instant of the server start that found the work unfinished. */
  interruptedAt: string;
  /** False when the work may have ended just before the server did. */
  certain: boolean;
};

// ---------------------------
//----------------- OpenCode registration ------------
/** An MCP server as the service registers it (`PUT /api/experimental/mcp/:server`). */
export type OpenCodeMcpServerConfig =
  | { type: 'local'; command: string[]; cwd?: string; environment: Record<string, string>; codemode: boolean }
  | { type: 'remote'; url: string; headers: Record<string, string>; oauth: false; codemode: boolean };

// ── Local speech recognition ──────────────────────────────────────────
/** Explicit built-in catalog consumed by the installer, worker and local model administrator. */
export type ModelSpec = {
  id: string;
  label: string;
  revision: string;
  source: string;
  files: readonly (readonly [string, number, string])[];
  archive?: { bytes: number; digest: string };
  /** Absent on the existing transducer manifests and the separate punctuation asset. */
  architecture?: 'paraformer';
  /** Language coverage exposed to the host settings; legacy models are bilingual. */
  language?: 'zh-en' | 'zh-yue-en';
  /** Final silence is model-specific; chosen with tail-word regression measurements. */
  tailPaddingMs?: number;
};

// ---------------------------
//----------------- SESSION TITLE OWNERSHIP ------------
/**
 * Canonical owner of a session's `custom_name`, ordered from lowest to highest
 * precedence: `placeholder < content < engine < ai < engine_user < user`.
 *
 * Consumed by `database` (`sessions.db.ts`, `migrations.ts`), `providers`
 * (all synchronizers and AI title services), and `bots` (first-turn seed and
 * consolidation title generator).
 */
export type SessionTitleSource =
  | 'placeholder'
  | 'content'
  | 'engine'
  | 'ai'
  | 'engine_user'
  | 'user';

/** Outcome of evaluating one candidate title against the current session row. */
export type SessionTitleWriteAction = 'applied' | 'rejected' | 'unchanged';

/**
 * Pure decision produced by `decideSessionTitle()` and persisted atomically
 * by `sessionsDb.applySessionTitle()` and `sessionsDb.createSession()`.
 */
export type SessionTitleDecision = {
  action: SessionTitleWriteAction;
  reason: string;
  nextName: string | null;
  nextSource: SessionTitleSource;
  textChanged: boolean;
  sourceChanged: boolean;
};

/** Result returned by `sessionsDb.applySessionTitle()`. */
export type SessionTitleWriteResult = SessionTitleDecision & {
  applied: boolean;
  previousName: string | null;
  previousSource: SessionTitleSource;
};

// ---------------------------
//----------------- SCHEDULED MESSAGE ROWS ------------

/**
 * Status lifecycle of a persisted scheduled message row.
 *
 * Consumer: scheduled-messages service and repository.
 */
type ScheduledMessageStatus = 'pending' | 'sent' | 'failed' | 'cancelled';

/**
 * Raw SQLite row shape for `scheduled_messages`.
 *
 * Consumer: scheduled-messages service and dispatcher.
 */
export type ScheduledMessageRow = {
  id: string;
  user_id: number;
  session_id: string;
  content: string;
  options: string;
  scheduled_for: string;
  status: ScheduledMessageStatus;
  failure_reason: string | null;
  created_at: string;
  updated_at: string;
};

/**
 * A scheduled-message row joined with its session's workspace context, for
 * cross-session lists. The context fields are null when the session row has
 * been removed.
 *
 * Consumer: scheduled-messages service (`listPending`).
 */
export type ScheduledMessageWithContextRow = ScheduledMessageRow & {
  project_path: string | null;
  provider: string | null;
  /** The session's custom name; null when the session has none. */
  session_title: string | null;
};

// ---------------------------
//----------------- BOT USAGE TELEMETRY (LOCAL ONLY) ------------

/**
 * Controlled allowlist of daily-aggregated Bot usage telemetry keys stored in
 * `auth.db` (`bot_telemetry_daily`). Never leaves the host machine.
 *
 * Consumers: `bot-telemetry.service.ts`, `bot-telemetry.db.ts`, and Bot services.
 */
export type BotTelemetryMetricKey =
  | 'dream.trigger.scheduled'
  | 'dream.trigger.manual'
  | 'dream.completed'
  | 'dream.skipped'
  | 'dream.proposal_created'
  | 'dream.proposal_applied'
  | 'dream.proposal_dismissed'
  | 'dream.safety_blocked'
  | 'dream.failed'
  | 'dream.preempted'
  | 'agenda.item_created'
  | 'agenda.item_completed'
  | 'agenda.item_dropped'
  | 'agenda.check_run'
  | 'agenda.check_finding_waiting_user'
  | 'agenda.check_finding_completed'
  | 'agenda.check_silent_defer'
  | 'agenda.check_error'
  | 'agenda.check_preempted'
  | 'memory.recall.warm.total'
  | 'memory.recall.warm.hit'
  | 'memory.recall.warm.timeout'
  | 'memory.recall.warm.error'
  | 'memory.recall.auto.total'
  | 'memory.recall.auto.hit'
  | 'memory.recall.auto.timeout'
  | 'memory.recall.auto.error'
  | 'memory.mcp.recall'
  | 'memory.mcp.recall_hit'
  | 'memory.mcp.read'
  | 'memory.mcp.read_found'
  | 'memory.mcp.retain'
  | 'memory.mcp.invalidate'
  | 'memory.write.auto_consolidator'
  | 'memory.write.dream'
  | 'memory.undo.auto_consolidator'
  | 'memory.undo.dream'
  | 'memory.undo.mcp_agent'
  | 'memory.undo.other'
  | 'memory.user_invalidate'
  | 'embedding.query'
  | 'embedding.query_degraded'
  | 'embedding.batch'
  | 'embedding.batch_degraded'
  | 'external_memory.http.recall'
  | 'external_memory.http.degraded';

/** Buffered daily delta flushed transactionally into `bot_telemetry_daily`. */
export type BotTelemetryDelta = {
  dayUtc: string;
  botId: string;
  metricKey: BotTelemetryMetricKey;
  count: number;
  durationSumMs: number;
  durationMaxMs: number;
};

/** Aggregated counters returned by `botTelemetryDb.queryAggregatesSince()`. */
export type BotTelemetryAggregateRow = {
  metricKey: string;
  count: number;
  durationSumMs: number;
  durationMaxMs: number;
};

/** Supported window sizes for `GET /api/bots/metrics`. */
export type BotMetricsWindowDays = 7 | 30 | 90;

/**
 * Local-only Bot feature usage telemetry snapshot returned by `GET /api/bots/metrics`.
 * Contains strictly numeric counters, rates, and durations — zero message content or secrets.
 */
export type BotMetricsResponse = {
  windowDays: BotMetricsWindowDays;
  retentionDays: 90;
  generatedAt: string;
  storageScope: 'local_only';
  adoption: {
    activeBots: number;
    dreamEnabledBots: number;
    dreamEnabledRate: number;
    agendaEnabledBots: number;
    agendaEnabledRate: number;
  };
  dream: {
    triggers: { scheduled: number; manual: number };
    outcomes: {
      completed: number;
      skipped: number;
      proposalCreated: number;
      proposalApplied: number;
      proposalDismissed: number;
      safetyBlocked: number;
      failed: number;
      preempted: number;
    };
  };
  agenda: {
    items: { created: number; completed: number; dropped: number };
    checks: {
      runs: number;
      findingWaitingUser: number;
      findingCompleted: number;
      silentDefer: number;
      error: number;
      preempted: number;
      effectiveFindingRate: number | null;
      silentDeferRate: number | null;
    };
  };
  memory: {
    recall: {
      warm: { total: number; hit: number; timeout: number; error: number; hitRate: number | null; timeoutRate: number | null };
      auto: { total: number; hit: number; timeout: number; error: number; hitRate: number | null; timeoutRate: number | null };
      mcp: { total: number; hit: number; hitRate: number | null };
    };
    mcpTools: { recall: number; read: number; readFound: number; retain: number; invalidate: number };
    writes: { autoConsolidator: number; mcpAgent: number; dream: number };
    undo: {
      total: number;
      bySource: { autoConsolidator: number; dream: number; mcpAgent: number; other: number };
      autoConsolidatorUndoRate: number | null;
    };
    userManualInvalidates: number;
  };
  retrieval: {
    embedding: {
      enabled: boolean;
      model: string | null;
      queryCount: number;
      queryDegradedCount: number;
      queryDegradedRate: number | null;
      queryAvgMs: number | null;
      queryMaxMs: number | null;
      batchCount: number;
      batchDegradedCount: number;
    };
    externalMemory: {
      configured: boolean;
      recall: {
        count: number;
        degradedCount: number;
        degradedRate: number | null;
        avgMs: number | null;
        maxMs: number | null;
      };
    };
  };
};
