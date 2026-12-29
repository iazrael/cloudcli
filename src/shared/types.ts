import type { TFunction } from 'i18next';
import type { CSSProperties } from 'react';
import type { NavigateFunction } from 'react-router-dom';

//----------------- LLM PROVIDER MODEL CATALOG ------------

/**
 * The chat wire contract is defined once in `shared/protocol/chatEvents.ts`.
 * The client re-exports it instead of restating it: the previous second copy
 * had silently drifted from the server's by seven fields.
 */
import type { BotCoordinatorProvider, McpScope, McpTransport } from '@shared/protocol/capabilities';
import type { LoadingProgressEvent as LoadingProgress } from '@shared/protocol/frames';
import type {
  LLMProvider,
  MemoryCitation,
  MessageKind,
  NormalizedMessage as WireNormalizedMessage,
  AnsweredQuestion,
  AsyncQuestion,
  BotContextBadge,
  CompactionInfo,
  LiveTaskStatus,
  SubagentActivity,
  SubagentInfo,
  WorkflowInfo
} from '@shared/protocol/chatEvents';
import type { ProviderQuotaData } from '@shared/protocol/quota';
import type { SystemUpdateRefusal, SystemUpdateStatus } from '@shared/protocol/system-update';

/**
 * The sessions ticked for a bulk action, scoped to the one project whose list
 * is in selection mode. Scoping it keeps a delete from mixing rows of two
 * projects, and lets every other project row be handed a constant `null`.
 */
export type SidebarSessionSelection = {
  projectId: string;
  sessionIds: ReadonlySet<string>;
};
export type {
  ChatSubscribedEvent,
  LoadingProgressEvent,
  LoadingProgressEvent as LoadingProgress,
  ProtocolErrorEvent,
  ServerEvent,
  WebsocketReconnectedEvent } from '@shared/protocol/frames';

export type {
  BotCoordinatorProvider,
  McpScope,
  McpTransport,
  ProviderCapabilities,
  ProviderMcpCapabilities } from '@shared/protocol/capabilities';

export type {
  ProviderQuotaBucket,
  ProviderQuotaData,
  ProviderQuotaGroup,
  ProviderQuotaGroupPartitioning,
  ProviderQuotaResetConsumeInput,
  ProviderQuotaResetConsumeResult,
  ProviderQuotaResetCredit,
  ProviderQuotaResetCredits } from '@shared/protocol/quota';

export type {
  ActiveBackgroundTask,
  AnsweredQuestion,
  ApprovalNoteStatus,
  AsyncQuestion,
  BackgroundTaskStatus,
  BotContextBadge,
  CompactionInfo,
  GatewayEventKind,
  LiveTaskStatus,
  LLMProvider,
  MemoryCitation,
  MessageKind,
  PermissionDecisionReceipt,
  PermissionNoteDeliveryStage,
  PermissionNoteTiming,
  ServerEventKind,
  ScheduledJobsChangedEvent,
  SessionRemovedEvent,
  SessionUpsertedEvent,
  SessionUpsertedProject,
  SideQuestion,
  SideQuestionEvent,
  SideQuestionStatus,
  SubagentActivity,
  SubagentInfo,
  TaskUsage,
  WorkflowAgentActivity,
  WorkflowAgentInfo,
  WorkflowAgentProgress,
  WorkflowInfo } from '@shared/protocol/chatEvents';

/**
 * Kinds a timeline row can carry: the wire kinds plus the ones the client
 * builds for itself and never receives from a provider.
 *
 * `interactive_prompt` is the only such kind today — the composer synthesizes
 * it locally so a prompt the user is answering renders in place. Keeping it out
 * of `MessageKind` is what stops it from looking like something an engine may
 * emit.
 */
export type TimelineMessageKind = MessageKind | 'interactive_prompt';

/**
 * One row as the session timeline holds it: the wire message plus the local
 * bookkeeping the client adds to it.
 *
 * The extra fields never travel — they exist only between a send and the
 * persisted turn that retires its optimistic echo — so they are stated here
 * rather than widening the wire contract everyone else has to honour.
 */
export type NormalizedMessage = Omit<WireNormalizedMessage, 'kind'> & {
  kind: TimelineMessageKind;
  /**
   * Set on the optimistic echo of a message sent as a replacement for an
   * already-sent one; the truncate that follows spares the newest echo with
   * this stamp from being dropped with the turns it replaces.
   */
  replacesAnchorId?: string;
};


/** One selectable model in a provider's model menu, including its optional reasoning-effort choices. */
export type ProviderModelOption = {
  value: string;
  label: string;
  group?: string;
  description?: string;
  recordId?: number;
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
 * The full model catalog for one provider: every option plus the value used when the user has not chosen one.
 * `EFFORT_LEVELS` lists, weakest first, the reasoning-effort levels a custom model may declare in the model
 * library; the server derives it from the provider, not from the options, and it is empty without effort support.
 * `CUSTOM_MODELS_ONLY` is the user's "use only my models" flag: while it is on and a custom model exists, the
 * server lists only custom models and the first is `DEFAULT`. Older servers omit it, which means off.
 */
export type ProviderModelsDefinition = {
  OPTIONS: ProviderModelOption[];
  DEFAULT: string;
  EFFORT_LEVELS?: string[];
  CUSTOM_MODELS_ONLY?: boolean;
};

/**
 * User-supplied fields for creating or editing a custom provider model entry.
 * `effort` lists the reasoning-effort levels the model accepts; omit it to keep
 * the stored levels on edit, send `null` to clear them.
 */
export type CustomProviderModelInput = {
  model: string;
  id: string;
  effort?: {
    values: string[];
    default?: string;
  } | null;
};

/** Mutation callbacks a model menu calls to persist custom provider models. */
export type ProviderModelActions = {
  create(provider: LLMProvider, input: CustomProviderModelInput): Promise<void>;
  update(
    provider: LLMProvider,
    existing: ProviderModelOption,
    input: CustomProviderModelInput,
  ): Promise<void>;
  remove(provider: LLMProvider, existing: ProviderModelOption): Promise<void>;
  /** Turns the provider's "use only my models" flag on or off. */
  setCustomModelsOnly(provider: LLMProvider, enabled: boolean): Promise<void>;
};

// ---------------------------

//----------------- PROJECTS AND SESSIONS ------------

/** Identifies the workspace pane the user is looking at; plugin panes are namespaced by plugin id. */
export type AppTab = 'chat' | 'files' | 'shell' | 'git' | 'browser' | 'scheduled' | 'executions' | `plugin:${string}`;

/** A message queued to be sent to a session at a future time. */
export type ScheduledMessage = {
  id: string;
  sessionId: string;
  content: string;
  options: Record<string, unknown>;
  /** ISO instant, so the schedule does not move when the user changes time zone. */
  scheduledFor: string;
  status: 'pending' | 'sent' | 'failed' | 'cancelled';
  /** Why it did not go, when `status` is `failed`. */
  failureReason: string | null;
  /**
   * Which workspace and engine the target session belongs to, so cross-session
   * lists (the tasks hub) can label and jump to it. Null when the session row
   * has been removed or the list was fetched without the session join.
   */
  projectPath: string | null;
  provider: string | null;
  /** The session's custom name, when it has one. */
  sessionTitle: string | null;
  createdAt: string;
};

/** How a scheduled job's last finished run ended. */
export type ScheduledJobStatus = 'succeeded' | 'failed' | 'skipped' | 'missed';

/**
 * A prompt the server fires on a schedule: recurring on a cron expression, or
 * a one-off at `runAt`.
 *
 * `sessionMode` decides where each occurrence runs: `reuse` sends it into the
 * bound conversation, `new` creates a fresh session per run so a daily job's
 * context never accumulates. A `reuse` job with `rotateAfterDays` moves to a
 * fresh session (archiving the old one) once its bound session is that many
 * days old, so it keeps one live conversation that stays fast to open. A
 * one-off disables itself once it has fired, so it drops out of the composer
 * banner and reads as completed.
 */
export type ScheduledJob = {
  id: string;
  name: string;
  provider: LLMProvider;
  projectPath: string;
  sessionId: string | null;
  sessionMode: 'reuse' | 'new';
  /** `reuse` only: days a bound session lives before runs move to a fresh one; `null` never rotates. */
  rotateAfterDays: number | null;
  prompt: string;
  options: Record<string, unknown>;
  /** Standard five-field cron expression, evaluated in `timezone`. */
  cronExpression: string;
  /** IANA zone the expression is read in, captured from the creating client. */
  timezone: string;
  /** ISO instant of a one-off task; `null` for a recurring job. */
  runAt: string | null;
  enabled: boolean;
  nextRunAt: string;
  lastRunAt: string | null;
  lastStatus: ScheduledJobStatus | null;
  /** Owning project Bot id when bound to a Bot; null for plain scheduled jobs. */
  botId?: string | null;
  createdAt: string;
};

/** One attempt of a scheduled job, shown in the job's run history. */
export type ScheduledJobRun = {
  id: string;
  jobId: string;
  /** The session the occurrence ran in; for `new` jobs, the one it created. */
  sessionId: string | null;
  trigger: 'schedule' | 'manual';
  status: 'running' | ScheduledJobStatus;
  error: string | null;
  startedAt: string;
  finishedAt: string | null;
};

/** Form submission payload emitted by `ScheduledJobForm` and consumed by `ScheduledJobsPanel`. */
export type ScheduledJobFormInput = {
  name: string;
  prompt: string;
  provider: LLMProvider;
  sessionMode: 'reuse' | 'new';
  /** Only set for `reuse` jobs; `null` creates and binds a fresh session on first run. */
  sessionId?: string | null;
  options: ScheduledJob['options'];
  /** Set for a recurring job; `runAt` is set instead for a one-off. */
  cronExpression?: string;
  runAt?: string;
  timezone: string;
  /** Only sent for a `reuse` job; `null` turns rotation off. */
  rotateAfterDays?: number | null;
};

/** Request payload for `POST /api/scheduled-jobs`, shared by `api.scheduledJobs.create` and `useScheduledJobs`. */
export type ScheduledJobCreatePayload = {
  name: string;
  prompt: string;
  sessionMode: 'reuse' | 'new';
  sessionId?: string;
  botId?: string;
  /** Reuse jobs only; omitted or null never rotates. */
  rotateAfterDays?: number | null;
  provider?: string;
  projectPath?: string;
  options?: unknown;
  /** A cron expression, or `runAt` for a one-off — exactly one of the two. */
  cronExpression?: string;
  runAt?: string;
  timezone: string;
};

/** Partial patch payload for `PATCH /api/scheduled-jobs/:id`, shared by `api.scheduledJobs.update` and `useScheduledJobs`. */
export type ScheduledJobUpdatePayload = {
  name?: string;
  /** Ignored when bound to an existing session; allowed for `new` and unbound `reuse` jobs. */
  provider?: string;
  prompt?: string;
  options?: unknown;
  cronExpression?: string;
  timezone?: string;
  /** ISO instant to re-arm as a one-off; null returns the job to its cron. */
  runAt?: string | null;
  sessionMode?: 'reuse' | 'new';
  sessionId?: string | null;
  /** Reuse jobs only; null turns rotation off. */
  rotateAfterDays?: number | null;
  enabled?: boolean;
};

/** A single conversation inside a project, as returned by the sessions API and rendered in the sidebar and chat. */
export type ProjectSession = {
  id: string;
  title?: string;
  /**
   * The session's label. Every provider's row carries it here: the
   * synchronizers write what they derive into `custom_name` and the row
   * surfaces that as `summary`. There is deliberately no `name` alternative —
   * one used to be declared, nothing ever sent it, and the readers that
   * preferred it showed a placeholder instead of the real label.
   */
  summary?: string;
  createdAt?: string;
  created_at?: string;
  updated_at?: string;
  lastActivity?: string;
  messageCount?: number;
  provider?: LLMProvider;
  __provider?: LLMProvider;
  // Git worktree the session actually runs in, when an engine rebound it out
  // of the owning project's main checkout; the workspace header labels the
  // session with the branch. Null/absent for main-checkout sessions.
  worktreePath?: string | null;
  worktreeBranch?: string | null;
  // True when the user pinned the session: sidebar lists put it above every
  // unpinned session, with activity time still ordering each group.
  isPinned?: boolean;
  // Tags the session with the owning project's DB `projectId` so UI handlers
  // (session switching, sidebar focus, etc.) can match against selectedProject.
  __projectId?: string;
  // Canonical app id of the fork source; absent/null for unrelated sessions.
  forkedFromSessionId?: string | null;
  // Ancestor context for the Projects tree only; excluded from pagination and
  // the Conversations feed (upstream #1621).
  forkAncestors?: ProjectSession[];
  // Cross-engine coordinator session id when this session is an orchestrated worker.
  orchestrationParentSessionId?: string | null;
  // Owning project Bot id when this session belongs to a Bot; null for plain sessions.
  botId?: string | null;
  // IM platform this conversation is bound to through an active IM conversation;
  // absent/null for non-IM sessions, so Bot sessions can be marked with their origin channel.
  imChannelType?: ImPlatform | null;
  // Scheduled job this session belongs to (a `reuse` job's bound target or a run's
  // session); absent/null for sessions unrelated to scheduled jobs.
  scheduledJobId?: string | null;
  [key: string]: unknown;
}

/** Pagination metadata returned alongside a project's session page. */
export type ProjectSessionMeta = {
  total?: number;
  hasMore?: boolean;
  [key: string]: unknown;
};

// After the projectName → projectId migration the backend no longer returns a
// folder-derived `name` string. Projects are now addressed everywhere by the
// DB-assigned `projectId` (primary key in the `projects` table), and the UI
// uses the same identifier for routing, state keys and API calls.
/** A workspace project as the UI knows it: identity, path, star state and its loaded sessions. */
export type Project = {
  projectId: string;
  displayName: string;
  fullPath: string;
  path?: string;
  isStarred?: boolean;
  sessions?: ProjectSession[];
  sessionMeta?: ProjectSessionMeta;
  [key: string]: unknown;
}


// ---------------------------

//----------------- SELF-UPDATE ------------

/**
 * Self-update shapes served by `/api/system/update*`, rendered by the sidebar
 * update banner and the version modal. Defined once in
 * `shared/protocol/system-update.ts` for both sides.
 */
export type { SystemUpdateRefusal, SystemUpdateStatus };

/** What `useSystemUpdate` hands to the workspace shell, sidebar and version modal. */
export type SystemUpdateController = {
  status: SystemUpdateStatus | null;
  updateAvailable: boolean;
  /** Whether this install has a deployable source repository; the sidebar keeps a standing deploy entry for it. */
  deployConfigured: boolean;
  isUpdating: boolean;
  /** True once the running server serves a different build commit than this page loaded. */
  reloadAvailable: boolean;
  isChecking: boolean;
  checkNow: () => Promise<SystemUpdateStatus | null>;
  reload: (refresh?: boolean) => Promise<SystemUpdateStatus | null>;
};

// ---------------------------

//----------------- RELEASES ------------

/** The latest GitHub release for the app, rendered by the update prompt and the About tab. */
export type ReleaseInfo = {
  title: string;
  body: string;
  htmlUrl: string;
  publishedAt: string;
};

// ---------------------------

//----------------- SESSION PROCESSING STATE ------------

/**
 * One background task — a spawned agent, a workflow run or a backgrounded
 * command — that a session still has running after its turn ended. Listed by
 * the running-sessions poll and derived from the transcript between polls;
 * `taskId` is what `chat.stop-task` addresses.
 */

export type BackgroundTaskSummary = {
  taskId: string;
  toolUseId: string;
  /** The SDK's kind: `local_agent`, `local_workflow` or `local_bash`. */
  taskType: string;
  description: string;
  workflowName?: string;
  /** When the task started (epoch ms). The activity indicator counts from the earliest. */
  startedAt: number;
  /**
   * The task was launched by a subagent or workflow agent, not by the
   * session's own turn: its `toolUseId` names a call in that agent's
   * transcript, so no card in this session's transcript matches it. Listed so
   * it can still be stopped; not counted as the session's own work.
   */
  nested?: boolean;
};

/** What a busy session is doing, as shown by the activity indicator: producing a response, or only running background tasks. */
export type SessionActivity = {
  /** Provider-supplied status line; null renders the default activity label. */
  statusText: string | null;
  canInterrupt: boolean;
  /**
   * When this request was first marked as processing (client clock). Drives
   * the elapsed-time display and the stale `chat_subscribed` idle-ack guard.
   * For background-only work it is the earliest task's start.
   */
  startedAt: number;
  /**
   * Set when no response is being produced and only background tasks keep
   * the session busy. The composer stays usable: the CLI accepts a new turn
   * while they run.
   */
  background?: boolean;
  /** The background tasks the session still has running, with or without a response in flight. */
  tasks?: BackgroundTaskSummary[];
  /**
   * The round was submitted and the engine has not started its turn yet, so
   * the conversation waits for the engine instead of working on the round.
   */
  queued?: boolean;
  /** The engine runs a turn of its own, such as a background report. */
  reporting?: boolean;
};

/** Every busy session, keyed by session id. Read it to tell whether a session is busy; check `background` to tell how. */
export type SessionActivityMap = ReadonlyMap<string, SessionActivity>;

/**
 * Marks a response or background phase as active; a new send starts a response phase immediately.
 * `awaitingApproval` is for an approval card that arrives on its own: it leaves an existing entry
 * untouched and, when the session is idle, records background work rather than a response in flight.
 */
export type MarkSessionProcessing = (
  sessionId?: string | null,
  activity?: {
    statusText?: string | null;
    canInterrupt?: boolean;
    background?: boolean;
    awaitingApproval?: boolean;
    /** The engine holds the round and has not started its turn yet. */
    queued?: boolean;
    /** The engine runs a turn of its own, such as a background report. */
    reporting?: boolean;
  },
) => void;

/** Clears the response phase by default, or only the background phase with `backgroundOnly`. `ifStartedBefore` guards stale response acknowledgements. */
export type MarkSessionIdle = (
  sessionId?: string | null,
  opts?: { ifStartedBefore?: number; backgroundOnly?: boolean },
) => void;

/** Records the background tasks a session still has once its turn ended; an empty list marks it idle. */
export type MarkSessionBackground = (
  sessionId: string,
  tasks: BackgroundTaskSummary[],
) => void;

/** Reads one session's current activity without subscribing to the map, for logic that runs on a websocket frame. */
export type GetSessionActivity = (sessionId: string) => SessionActivity | undefined;

/** Replaces the whole processing map with the server's view, used by the periodic running-sessions poll. */
export type SyncProcessingSessions = (
  sessions: readonly SessionActivitySnapshot[],
) => void;

/** Reports whether one session is currently producing a response; false for one that only has background tasks running. */
export type IsSessionProcessing = (sessionId?: string | null) => boolean;

/** One running session as reported by the server, before it is folded into the client-side activity map. */
export type SessionActivitySnapshot = {
  sessionId: string;
  statusText?: string | null;
  canInterrupt?: boolean;
  startedAt?: number;
  /** True when the server lists the session for its background tasks alone, with no chat run. */
  background?: boolean;
  tasks?: BackgroundTaskSummary[];
  /**
   * The engine holds the round and has not started its turn yet, so the
   * conversation waits for the engine instead of working on the round.
   */
  queued?: boolean;
  /** The engine runs a turn of its own, such as a background report. */
  reporting?: boolean;
};

// ---------------------------

//----------------- REALTIME TRANSPORT ------------



// ---------------------------

//----------------- SHARED UI PRIMITIVES ------------

/** Progress state of a single queue row ('completed', 'in_progress', 'pending', 'failed' or 'skipped'), driving the indicator and text styling the Queue primitive renders. */
export type QueueItemStatus = 'completed' | 'in_progress' | 'pending' | 'failed' | 'skipped';

// ---------------------------

//----------------- AUTH ------------


// ---------------------------

//----------------- CHAT MESSAGES AND PERMISSIONS ------------

/** Permission preset a provider runs a turn under ('default', 'acceptEdits', 'auto', 'bypassPermissions' or 'plan'), chosen in the composer and sent with each message; the backend capability matrix decides which values a given provider accepts. */
export type PermissionMode = 'default' | 'acceptEdits' | 'auto' | 'bypassPermissions' | 'plan';

/** A non-image file attached to a chat message, described by its path in the server-managed attachment store plus display metadata so it can be listed and downloaded. */
export type ChatAttachment = {
  /** Absolute path inside the server-managed chat attachment store. */
  path?: string;
  name?: string;
  mimeType?: string;
  size?: number;
}

/** Where one composer attachment stands: waiting for a slot, uploading, stored, failed and retryable, or rejected before upload for its size. */
export type ComposerAttachmentStatus = 'queued' | 'uploading' | 'done' | 'failed' | 'tooLarge';

/** One attachment in the composer. `id` doubles as its upload identity, so retries reuse it and same-named files never mix. */
export type ComposerAttachmentItem = {
  id: string;
  file: File;
  status: ComposerAttachmentStatus;
  /** The server's descriptor, sent with the message; set once `status` is `done`. */
  uploaded?: unknown;
  /** Why the last upload failed; set while `status` is `failed`. */
  error?: string;
};

/** Why the composer cannot send yet: an attachment is unfinished, or one needs a retry or removal. `null` means nothing holds it back. */
export type ComposerAttachmentBlock = 'uploading' | 'failed' | null;

/** A file with its stored descriptor, for putting an already uploaded attachment back in the composer. */
export type UploadedComposerAttachment = {
  file: File;
  uploaded: unknown;
};

/** Owns every composer attachment and its upload, grouped by draft scope, so uploads outlive session switches. Progress has its own subscription so a percent change repaints one thumbnail, not the composer. */
export type ComposerAttachmentQueue = {
  add: (scope: string, files: File[]) => void;
  restore: (scope: string, entries: UploadedComposerAttachment[]) => void;
  remove: (id: string) => void;
  retry: (id: string) => void;
  take: (scope: string) => readonly ComposerAttachmentItem[];
  move: (from: string, to: string) => void;
  abortAll: () => void;
  getItems: (scope: string) => readonly ComposerAttachmentItem[];
  isReady: (scope: string) => boolean;
  getProgress: (id: string) => number;
  subscribe: (listener: () => void) => () => void;
  subscribeProgress: (id: string, listener: () => void) => () => void;
};

/** A chat attachment that is an image, extending ChatAttachment with the inline base64 data URL that Claude history uses when no stored path is available. */
export type ChatImage = {
  /** Inline data URL (Claude history stores image attachments as base64). */
  data?: string;
} & ChatAttachment;




/** One rendered entry in a chat transcript — a user turn, an assistant turn (plain text, tool call, thinking, interactive prompt, task notification, compaction summary, streaming segment) or an error row — and the shape the chat message list and message components consume. `isToolUse`/`isThinking`/… flags distinguish the assistant sub-shapes; `type` only carries user/assistant/error. */
export type ChatMessageType = 'user' | 'assistant' | 'error';

export type ChatMessage = {
  type: ChatMessageType;
  id?: string;
  content?: string;
  displayText?: string;
  timestamp: string | number | Date;
  images?: ChatImage[];
  files?: ChatAttachment[];
  taskStatus?: LiveTaskStatus;
  /** Set on the row standing for a background task's completion notice, with the status it reported. */
  taskNotificationStatus?: string;
  /** Live status of the tool call this row carries, when the provider reports one in flight. */
  toolStatus?: string;
  /** The agent this row spawned, when it spawned one. Its presence is what makes a row a subagent container. */
  subagent?: SubagentInfo;
  /** What that agent did, in order. Empty while the agent is still starting up. */
  subagentActivity?: SubagentActivity[];
  /** The workflow run this row launched, as the backend read it on the last history load. */
  workflow?: WorkflowInfo;
  /**
   * The provider's identifier for the transcript row behind this message, when
   * the provider has stable per-row identity. Present on user turns from
   * Claude; it is the anchor "edit this message" and "fork from here" send back.
   */
  transcriptAnchorId?: string;
  /**
   * Set on the optimistic echo of a message being sent as a replacement for an
   * already-sent one, naming the anchor it replaces. Local to this client.
   */
  replacesAnchorId?: string;
  /**
   * The model that produced this assistant turn, as the provider reported it
   * on the transcript row. Absent on user turns and on rows the provider
   * fabricated locally, so the footer shows nothing rather than guessing.
   */
  model?: string;
  isThinking?: boolean;
  isStreaming?: boolean;
  isInteractivePrompt?: boolean;
  isToolUse?: boolean;
  /** Set on assistant rows synthesized from `<task-notification>` XML. */
  isTaskNotification?: boolean;
  /**
   * i18n key resolving the row's display text in the viewer's locale (chat
   * namespace). Set by the server on task notices whose wording is ours;
   * when absent the row renders its `content` verbatim.
   */
  summaryKey?: string;
  toolName?: string;
  toolInput?: unknown;
  toolResult?: ToolResult | null;
  toolId?: string;
  toolCallId?: string;
  commandName?: string;
  commandMessage?: string;
  commandArgs?: string;
  isLocalCommand?: boolean;
  isLocalCommandStdout?: boolean;
  isCompactSummary?: boolean;
  /** Set on the row that stands in for a compaction, so it is drawn as one. */
  compact?: CompactionInfo;
  /** The summary that compaction produced, folded into the row above rather than left loose. */
  compactSummary?: string;
  /** Set on the row marking where the session's context was cleared, so it is drawn as a divider. */
  contextCleared?: boolean;
  isSubagentContainer?: boolean;
  /**
   * Stored memory this reply drew on, lifted out of the engine's in-prose
   * markup by the provider adapter. Rendered as a footnote under the reply so
   * a memory-derived claim stays traceable.
   */
  memoryCitations?: MemoryCitation[];
  /**
   * Set on the two rows spliced in for one side question (upstream #1673):
   * the question row and its answer row carry the same marker, so the
   * transcript draws them as one tinted aside and never groups them with the
   * session's own rows. Absent on every row the session itself owns.
   */
  sideQuestion?: { sideQuestionId: string; sessionId: string; status: string };
  /**
   * Assistant rows: questions the engine asked mid-turn and kept working
   * through (Codex's `request_user_input_async`). Rendered as an answerable
   * card under the reply; each answer goes back as a user turn carrying
   * `answeredQuestions`.
   */
  asyncQuestions?: AsyncQuestion[];
  /** User rows: the questions this turn answers, as the provider read them off the reply. */
  answeredQuestions?: AnsweredQuestion[];
  /** User rows: Bot context badge stripped from the `[CloudCLI Bot Context]` envelope on the server. */
  botContextBadge?: BotContextBadge;
}

//----------------- BOT REPLY MEMORY BADGE ------------

/** Read-only `cloudcli-bot` MCP tool names surfaced on the Bot reply avatar header badge. */
export type BotMemoryReadOnlyToolName = 'bot_memory_recall' | 'bot_memory_read' | 'bot_state_get';

/** One recalled memory entry parsed from a `bot_memory_recall` tool result for the Bot reply badge. */
export type BotMemoryRecallBadgeHit = {
  content: string;
  source?: string;
  category?: string;
  score?: number;
};

/**
 * Aggregated read-only memory/knowledge tool call displayed inside the expandable
 * badge beside the Bot's reply avatar. Consumed by `botMemoryToolBadge.ts`,
 * `BotMemoryToolsBadge.tsx`, `MessageComponent.tsx`, `ToolGroupContainer.tsx`,
 * `ChatMessagesPane.tsx`, and `TranscriptExportDocument.tsx`.
 */
export type BotMemoryToolEntry = {
  id: string;
  tool: BotMemoryReadOnlyToolName;
  status: 'running' | 'done' | 'error';
  /** Short human-readable argument preview (e.g. search query or `qmd://...` URI). */
  query?: string;
  uri?: string;
  title?: string;
  found?: boolean;
  fromLine?: number;
  returnedLines?: number;
  truncated?: boolean;
  documentContent?: string;
  hits?: BotMemoryRecallBadgeHit[];
  activeGoals?: string[];
  blockers?: string[];
  nextWakeupNote?: string;
  totalActiveMemories?: number;
  /** Fallback text when the tool returned an error or unstructured output. */
  rawOutput?: string;
};

// ---------------------------

/** The user's locally persisted Claude preferences (default permission mode and allowed/disallowed tool lists, plus project sort order) read from and written back to browser storage. */
export type ClaudeSettings = {
  permissionMode: PermissionMode;
  allowedTools: string[];
  disallowedTools: string[];
  projectSortOrder: string;
  lastUpdated?: string;
  [key: string]: unknown;
}

/** A proposed Claude tool-permission rule derived from a denied tool call, offered to the user so that tool can be added to the stored allow list in one click. */
export type ClaudePermissionSuggestion = {
  toolName: string;
  entry: string;
  isAllowed: boolean;
}

/** Outcome of writing a tool-permission rule into the stored Claude settings, reporting whether it succeeded, whether the rule was already allowed, and the resulting settings. */
export type PermissionGrantResult = {
  success: boolean;
  alreadyAllowed?: boolean;
  updatedSettings?: ClaudeSettings;
}

/** A tool-permission request awaiting the user's decision, identified by its requestId and carrying the tool name, input and context needed to render the prompt and reply to the backend. */
export type PendingPermissionRequest = {
  requestId: string;
  toolName: string;
  input?: unknown;
  context?: unknown;
  sessionId?: string | null;
  receivedAt?: Date;
}

/** One question asked by the AskUserQuestion tool, with its answer options and whether more than one option may be selected. */
export type Question = {
  question: string;
  header?: string;
  options: QuestionOption[];
  multiSelect?: boolean;
}

/** Options for a programmatic session navigation, currently only whether the route change should replace the current history entry instead of pushing a new one. */
export type SessionNavigationOptions = {
  replace?: boolean;
};

/** Context handed to the workspace when a chat run creates a session, naming the provider that created it, the owning project and the session summary, so the session can be selected and labelled. */
export type SessionEstablishedContext = {
  provider: LLMProvider;
  project: Project;
  summary?: string | null;
  /** The model, effort and permission mode the session was created with. */
  selection?: { model?: unknown; effort?: unknown; permissionMode?: unknown };
  /** The New Session trigger the send started under. */
  newSessionTrigger?: number;
};

/** The result returned for a tool call, carrying its content, error flag, timestamp and any provider-specific extras that the tool renderers read. */
export type ToolResult = {
  content?: unknown;
  isError?: boolean;
  timestamp?: string | number | Date;
  toolUseResult?: unknown;
  [key: string]: unknown;
}

/** One selectable answer for a Question, with the label shown to the user and an optional explanatory description. */
export type QuestionOption = {
  label: string;
  description?: string;
};

// ---------------------------

//----------------- CHAT SESSION STORE ------------




// ---------------------------

//----------------- CHAT COMPOSER ------------

/**
 * A file the chat composer refused to attach, with why: `too-large` is over the size limit,
 * `too-many` arrived after the composer was full. The composer hook produces these and the
 * composer lists them in a dismissible notice, since a refused file never becomes an attachment chip.
 */
export type AttachmentRejection = {
  fileName: string;
  reason: 'too-large' | 'too-many';
};

/** Result payload of the chat `/model` slash command, describing the session's current provider and model plus the model catalog it may switch to, used to populate the command modal's model picker. */
export type ModelCommandData = {
  current?: {
    provider?: string;
    providerLabel?: string;
    model?: string;
  };
  available?: Partial<Record<LLMProvider, string[]>>;
  availableModels?: string[];
  availableOptions?: ProviderModelOption[];
  defaultModel?: string;
};

/** Result payload of the chat `/cost` slash command, carrying the session's context-window reading, its cumulative spend, and the input/output halves of each for the command modal's usage view. */
export type CostCommandData = {
  /** Context-window occupancy — what the composer's token counter shows. */
  tokenUsage?: {
    used?: number;
    total?: number;
  };
  /** Input/output split of `tokenUsage.used`. */
  tokenBreakdown?: {
    input?: number;
    output?: number;
  };
  /**
   * The session's whole spend; the detail's "total tokens" row reads this and
   * never `tokenUsage.used`, which shrinks after a compaction.
   */
  cumulativeUsage?: {
    used?: number;
    inputTokens?: number;
    outputTokens?: number;
  };
  provider?: string;
  model?: string;
  /** Account quota card, when the provider reports one. */
  quota?: ProviderQuotaData;
};

/** Result payload of the chat `/status` slash command, carrying server version, uptime, provider/model and process telemetry for the command modal's status view. */
export type StatusCommandData = {
  version?: string;
  packageName?: string;
  uptime?: string;
  model?: string;
  provider?: string;
  nodeVersion?: string;
  platform?: string;
  pid?: number;
  memoryUsage?: {
    rssMb?: number;
    heapUsedMb?: number;
    heapTotalMb?: number;
  };
};

/** Result payload of the chat `/help` slash command, carrying either pre-rendered help content or the list of available commands for the command modal's help view. */
export type HelpCommandData = {
  content?: string;
  format?: string;
  commands?: Array<{
    name: string;
    description?: string;
    namespace?: string;
  }>;
};

/** Wrapper pairing a CommandModalKind with its matching command result data; pass it as the single payload prop that tells the chat command modal which slash-command result to render, or null to close it. */
export type CommandModalPayload = {
  kind: CommandModalKind;
  data: HelpCommandData | ModelCommandData | CostCommandData | StatusCommandData;
};

/** A composer message queued while its session is still busy, holding the text, the in-memory and already-uploaded attachments and the send options snapshotted at queue time so it can be auto-sent unchanged once the session goes idle. */
export type QueuedDraft = {
  content: string;
  /** Browser files retained while this composer stays mounted, for editing. */
  attachments: File[];
  /** JSON-safe descriptors uploaded when the message is queued. */
  uploadedAttachments?: unknown[];
  /**
   * Send options snapshotted at queue time. Persisted with the draft so the
   * app-level auto-send can dispatch the message with the right model and
   * permission settings while another session is being viewed.
   */
  options?: QueuedSendOptions;
};

/** The answer to the prompt shown when sending over a session's background work: send now (stopping that work), queue the message until the work finishes, or do nothing. */
export type BackgroundSendChoice = 'send' | 'queue' | 'cancel';

/** An open background-work send prompt, listing the session's own background tasks as display strings. */
export type BackgroundSendPrompt = {
  work: string[];
};

//----------------- SETTINGS CLI VERSION ------------

/** One provider CLI's version state from `GET /api/providers/:provider/cli`: the installed version, the newest npm release (null when the CLI is not on npm or the registry did not answer), the command the update action runs, or why there is none ('bundled': it ships with CloudCLI; 'external': it is a CODEX_CLI_PATH install updated outside CloudCLI; 'platform': the hosting platform manages it), whether an update run is going on, and the most recent finished run since the server started. A page that sees `updateInProgress` polls until it turns false and then shows `lastUpdate` as that run's result. Loaded by useProviderCliVersion and rendered by the settings account view. */
export type ProviderCliStatus = {
  provider: LLMProvider;
  installed: boolean;
  installedVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  updateCommand: string | null;
  updateUnavailableReason: 'bundled' | 'external' | 'platform' | null;
  updateInProgress: boolean;
  lastUpdate: ProviderCliUpdateResult | null;
};

/** What one run of a CLI's own updater did, from `POST /api/providers/:provider/cli/update`: the command, its exit code (null when it could not start or timed out), the tail of its output, the version before and after, and why it failed (null when neither the exit code nor the output reports a failure). Returned by useProviderCliVersion and rendered by the settings account view. */
export type ProviderCliUpdateResult = {
  provider: LLMProvider;
  command: string;
  exitCode: number | null;
  output: string;
  previousVersion: string | null;
  installedVersion: string | null;
  failure: 'permission_denied' | 'timed_out' | 'failed' | null;
};

/** Viewport-relative placement box (right/bottom offsets plus max height and width) computed for a composer popover so the model and permission menus stay inside the window. */
//----------------- SETTINGS NOTIFICATION WEBHOOK ------------

/** Why a webhook delivery failed, exactly as the server stores it; the webhook card maps each value to a localized reason. */
export type NotificationWebhookDeliveryError =
  | 'invalidUrl'
  | 'insecureUrl'
  | 'blockedAddress'
  | 'timeout'
  | 'redirect'
  | 'httpStatus'
  | 'network'
  | 'tls'
  | 'dropped';

/** The outcome of the most recent webhook event after its last attempt, as the server records it; `status` is the HTTP status when the receiver answered, `type` the event type (e.g. run.completed, webhook.test). */
export type NotificationWebhookDelivery = {
  eventId: string;
  type: string;
  ok: boolean;
  status: number | null;
  error: NotificationWebhookDeliveryError | null;
  attempts: number;
  at: string;
};

/** The saved webhook destination as the notifications API returns it. The signing secret is never part of it, only whether one is set; `configured` is false until a URL has been saved. */
export type NotificationWebhookState = {
  configured: boolean;
  enabled: boolean;
  url: string;
  allowHttp: boolean;
  hasSecret: boolean;
  lastDelivery: NotificationWebhookDelivery | null;
};

/**
 * A message sent into a running turn (steering) that the agent has not read
 * yet. The composer shows it as a card until its echo reaches the transcript;
 * `status` is `sending` until the server confirms it reached the turn, then
 * `accepted`. Local to the tab that sent it.
 */
export type PendingSteer = {
  /** The UUID the message was sent with; its transcript row and live echo carry it too. */
  messageId: string;
  /** The session whose turn it was sent into. */
  sessionKey: string;
  content: string;
  /** Browser files kept so the message can go back into the composer intact. */
  attachments: File[];
  /** Descriptors uploaded before it was sent, reused if it has to be queued instead. */
  uploadedAttachments: unknown[];
  status: 'sending' | 'accepted';
};

/**
 * What became of a steered message, as the realtime handler reports it to the
 * composer: `accepted` (the server put it into the turn), `refused` (the turn
 * had already ended, so it should go out as the next turn) or `delivered` (the
 * agent read it; its echo is in the transcript). `delivered` is reported for
 * every live user message, so the composer matches it against its own ids.
 */
export type SteerOutcome = 'accepted' | 'refused' | 'delivered';

/** Viewport-relative placement box (right offset, vertical bottom or top offset, plus max height and width) computed for a composer popover so menus stay inside the window and flip downward when space above is tight. */
export type ComposerMenuAnchor = {
  right: number;
  bottom?: number;
  top?: number;
  maxHeight: number;
  maxWidth: number;
};

/** One selectable slash command — built-in, user-defined or skill-backed — as listed in the chat composer's command menu and executed when the user picks it. */
export type SlashCommand = {
  name: string;
  description?: string;
  namespace?: string;
  path?: string;
  /** `engine` commands (such as `/compact`) are sent to the engine as message text. */
  type?: 'built-in' | 'custom' | 'skill' | 'engine' | string;
  metadata?: Record<string, unknown>;
  [key: string]: unknown;
};

/** Discriminator naming which slash-command result the chat command modal is showing: 'help', 'models', 'cost' or 'status'. */
type CommandModalKind = 'help' | 'models' | 'cost' | 'status';

// ---------------------------

//----------------- CHAT VOICE ------------

/** Microphone placement next to send controls or in the active recording dock. */
export type VoiceButtonMode = 'primary' | 'secondary' | 'dock';

/** State of the independent ASR turn; the normal composer owns its draft separately. */
export type VoiceInputState = 'idle' | 'connecting' | 'recording' | 'finalizing' | 'uncertain';

/** Input event source that initiated a voice turn, used for iOS/PWA gesture diagnostics. */
export type VoiceStartTrigger = 'touchstart' | 'pointerdown' | 'click' | 'retry';

/** Public metadata of a pinned built-in ASR model; never contains a disk absolute path. */
export type AsrModelOption = {
  language?: 'zh-en' | 'zh-yue-en';
  modelId: string;
  label: string;
  revision: string;
  source: string;
  totalBytes: number;
  downloadBytes: number;
  importDirectory: string;
  cached?: boolean;
};

/** Authenticated host ASR model status, shared by chat and settings. */
export type AsrModelStatus = {
  status: 'disabled' | 'missing' | 'downloading' | 'warming' | 'ready' | 'error' | 'unsupported';
  bytes: number;
  totalBytes: number;
  language: 'zh-en' | 'zh-yue-en';
  modelId: string;
  license: string;
  source: string;
  revision?: string;
  importDirectory?: string;
  error?: string;
  label?: string;
  catalog?: AsrModelOption[];
  pendingModel?: AsrModelOption;
  active?: boolean;
  downloadBytes?: number;
  transferBytes?: number;
  cached?: boolean;
  /** Optional punctuation restoration model state managed independently from the ASR weights. */
  punctuation?: {
    enabled: boolean;
    status: 'disabled' | 'downloading' | 'warming' | 'ready' | 'error';
    bytes: number;
    downloadBytes: number;
    totalBytes: number;
    error?: string;
  };
};

/** A concrete authorized chat target for a local ASR turn. */
export type VoiceTurnTarget = { sessionId: string; options: Record<string, unknown>; attachmentIds?: string[] };


/** Immutable snapshot of the app-level text-to-speech player for one utterance — its play state plus any error message — read by components so read-aloud state survives re-renders and chat switches. */
export type VoiceSnapshot = { state: VoicePlayState; error: string | null };

/** Playback state of a text-to-speech utterance: 'idle', 'loading' or 'playing'. */
export type VoicePlayState = 'idle' | 'loading' | 'playing';

// ---------------------------

//----------------- CHAT STORAGE ------------

/**
 * Composer options captured when a message is queued, so the message can be
 * sent later with the exact settings (model, permission mode, tools) the
 * session's composer had at queue time — even from outside the composer,
 * e.g. the app-level auto-send that fires while another session is viewed.
 */
export type QueuedSendOptions = Record<string, unknown>;

// ---------------------------

//----------------- CHAT MESSAGE RENDERING ------------

/** Function that turns an old/new string pair into rendered diff lines; the chat session state supplies one memoized, caching instance so each file diff is computed only once. */
export type DiffCalculator = (oldStr: string, newStr: string) => DiffLine[];

/** One line of a rendered file diff, marked 'added' or 'removed', with its text and line number. */
export type DiffLine = {
  type: 'added' | 'removed';
  content: string;
  lineNum: number;
};

/** How many lines one file edit added and removed, for the `+12 -3` badge on a diff's header. */
export type DiffStats = {
  added: number;
  removed: number;
};

// ---------------------------

/** A quote in a sent message, as read off its rendered blockquote when it is clicked: the quoted text, and the session it was taken from when the quote names another one (null when it was said in the session it sits in). Passed up from the markdown renderer so the chat can scroll to the reply the text came from. */
export type QuoteReference = {
  quote: string;
  sessionId: string | null;
};

//----------------- CHAT TOOL RENDERING ------------

/** One entry of an agent todo list as produced by the TodoWrite/TodoRead tools, rendered as a single status row in the tool todo-list view. */
export type TodoItem = {
  id?: string;
  content: string;
  status: string;
  priority?: string;
  activeForm?: string;
};

/** Display state of a tool call — 'running', 'completed', 'error' or 'denied' — used to choose the status badge and styling shown beside it in the transcript. */
export type ToolStatus = 'running' | 'completed' | 'error' | 'denied';

/** Props contract that every interactive permission panel implements, giving the panel the pending request and the callback it calls to allow or deny that request; use it when registering a panel in the permission panel registry. */
export type PermissionPanelProps = {
  request: PendingPermissionRequest;
  /** Display name of the provider that raised the request ("OpenCode"); panels show it in their titles instead of a hardcoded engine name. */
  providerLabel?: string;
  onDecision: (
    requestIds: string | string[],
    decision: { allow?: boolean; message?: string; updatedInput?: unknown },
  ) => void;
};

// ---------------------------

//----------------- CODE EDITOR ------------

/** The before/after strings of a pending edit attached to a file opened in the code editor, used to drive the editor's inline merge/diff view; extra keys are tolerated because it comes straight from tool payloads. */
export type CodeEditorDiffInfo = {
  old_string?: string;
  new_string?: string;
  [key: string]: unknown;
};

/** A file handed to the code editor for viewing or editing, carrying its display name, absolute workspace path, owning DB projectId for read/save requests and any diff to highlight. */
export type CodeEditorFile = {
  name: string;
  path: string;
  // DB projectId; used by the editor to build `/api/file-tree/projects/:projectId/file`
  // URLs for reading and saving content.
  projectId?: string;
  diffInfo?: CodeEditorDiffInfo | null;
  // 1-based line to reveal when the file opens (from a `path:line` reference).
  line?: number | null;
  [key: string]: unknown;
};

/** One request to reveal a line in the editor. The code editor builds a new object per opened file so the surface can tell a fresh request apart from a re-render, and jump only once per request. */
export type CodeEditorGotoTarget = {
  // 1-based, clamped to the document by the editor surface.
  line: number;
};

/**
 * Where the local image references inside a rendered Markdown document resolve
 * from. Markdown paths are relative to the document that carries them, so
 * `baseDir` is that document's absolute directory; `projectId` addresses the
 * files route that serves it, and `isExternal` marks a document that lives
 * outside the project (read through the external read-only route instead).
 */
export type MarkdownImageContext = {
  projectId?: string;
  projectPath?: string;
  baseDir?: string;
  isExternal: boolean;
};

/** The category of browser-renderable media a file maps to, used by the code editor to decide whether to show an inline image, PDF, video or audio preview instead of a text buffer. */
export type PreviewKind = 'image' | 'pdf' | 'video' | 'audio';

// ---------------------------

//----------------- FILE TREE ------------

/** Progress, completion or failure state of one in-flight file-tree upload, produced by the upload hook and rendered by the file tree's progress banner. */
export type FileTreeUploadProgressState = {
  status: 'uploading' | 'complete' | 'error';
  progress: number;
  fileCount: number;
  uploadedCount?: number;
  fileName?: string;
  targetPath?: string;
  error?: string;
};

/** Which density the file tree renders its rows at (simple, compact or detailed), chosen in the file tree header and persisted in local storage. */
export type FileTreeViewMode = 'simple' | 'compact' | 'detailed';

/** One request to reveal a directory in the file tree, coming from a `path/` reference in a chat message. The workspace builds a new object per click so the tree re-reveals a folder the user collapsed again in the meantime. */
export type DirectoryRevealRequest = {
  // As written in the message: relative to the project root, or absolute.
  path: string;
};

/** One file or directory entry in a project's file listing; used across the file tree for rendering. The server lists one directory level at a time, so `children` and the `children*` flags are attached by the file tree itself for expanded folders and search results. */
export type FileTreeNode = {
  name: string;
  type: FileTreeItemType;
  path: string;
  size?: number;
  modified?: string;
  permissionsRwx?: string;
  children?: FileTreeNode[];
  // Set on an expanded folder whose entries are still being fetched or failed to load.
  childrenStatus?: 'loading' | 'error';
  childrenError?: string;
  // The server stopped listing this folder at its per-directory entry cap.
  childrenTruncated?: boolean;
  // Set when the entry itself is a symbolic link on disk.
  isSymlink?: boolean;
  [key: string]: unknown;
};

/** One match from the project file search endpoint: a file-tree node plus its `/`-separated path relative to the project root. Used by the file tree search box, chat `@` mentions, the command palette and chat file-reference resolution. */
export type FileTreeSearchMatch = FileTreeNode & { relativePath: string };

/** Body of the project file search endpoint. `truncated` means more entries matched than the requested limit; `indexIncomplete` means the project was too large to index fully, so some files can never match. */
export type FileTreeSearchResponse = {
  results: FileTreeSearchMatch[];
  truncated: boolean;
  indexIncomplete: boolean;
};

/** The image the file tree asked to preview, carrying the path plus the DB `projectId` the image viewer needs to build its raw content URL. */
export type FileTreeImageSelection = {
  name: string;
  path: string;
  projectPath?: string;
  // DB projectId; used by ImageViewer to build the raw content URL.
  projectId: string;
};


/** Whether a file tree entry is a file or a directory; use it instead of repeating the string union wherever `FileTreeNode`-shaped data is handled. */
type FileTreeItemType = 'file' | 'directory';

// ---------------------------

//----------------- GIT PANEL ------------

/** The old/new text of a single edit, handed to the code editor so it can open a file focused on that change. */
type FileDiffInfo = {
  old_string: string;
  new_string: string;
};

/** Callback the git panel calls to open a file in the code editor, optionally focused on one edit. */
export type FileOpenHandler = (filePath: string, diffInfo?: FileDiffInfo) => void;


/** Which tab the git panel is showing (changes, compare, history, branches or worktrees), driving both the tab bar and which data its controller loads. */
export type GitPanelView = 'changes' | 'compare' | 'history' | 'branches' | 'worktrees';

/** Single-letter git status of a changed file (M, A, D, R or U), used to pick its label and badge styling; the Changes tab groups only M/A/D/U, while R (renamed) appears in the Compare tab. */
export type FileStatusCode = 'M' | 'A' | 'D' | 'R' | 'U';

/** The git action a confirmation dialog is guarding, selecting that dialog's title, action label and colour scheme. */
export type ConfirmActionType = 'discard' | 'delete' | 'commit' | 'pull' | 'push' | 'publish' | 'revertLocalCommit' | 'deleteBranch';

/** Payload of the git status endpoint: the current branch plus working-tree paths grouped by status, or the error and `notGitRepository` fields when the project has no usable repository. */
export type GitStatusResponse = {
  branch?: string;
  hasCommits?: boolean;
  modified?: string[];
  added?: string[];
  deleted?: string[];
  untracked?: string[];
  /** Paths with index-side changes — mirrors the real git index. */
  staged?: string[];
  error?: string;
  details?: string;
  /** True when the project directory is not a git repository — the UI offers `git init`. */
  notGitRepository?: boolean;
};

/** Upstream state of the current branch (remote name, ahead/behind counts, up-to-date flag) that the git panel header and branches view use to enable fetch, pull, push and publish. */
export type GitRemoteStatus = {
  hasRemote?: boolean;
  hasUpstream?: boolean;
  branch?: string;
  remoteBranch?: string;
  remoteName?: string | null;
  ahead?: number;
  behind?: number;
  isUpToDate?: boolean;
  message?: string;
  error?: string;
};

/** One commit in the history list, including the parent hashes and ref decorations the commit graph needs to lay out lanes. */
export type GitCommitSummary = {
  hash: string;
  author: string;
  email?: string;
  date: string;
  message: string;
  stats?: string;
  /** Parent commit hashes — drives the History view commit graph. */
  parents?: string[];
  /** Ref decorations, e.g. "HEAD -> main", "origin/main", "tag: v1.0". */
  refs?: string[];
};

/** Unified diff text keyed by file path, used both for working-tree diffs and for the per-file diffs of an expanded commit. */
export type GitDiffMap = Record<string, string>;

/** A pending confirmation dialog — its message, confirm handler and optional escalated alternative — raised by git panel actions and rendered by the shared Confirmation UI. */
export type ConfirmationRequest = {
  type: ConfirmActionType;
  message: string;
  onConfirm: () => Promise<void> | void;
  alternateConfirmation?: {
    label: string;
    description: string;
    actionLabel: string;
    onConfirm: () => Promise<void> | void;
  };
};

/** The `error` and `details` fields any git API response may carry; intersect it with a route's own payload type instead of redeclaring them. */
export type GitApiErrorResponse = {
  error?: string;
  details?: string;
};

/** Response of a git write endpoint such as commit, pull, push or revert: the shared error fields plus `success` and the raw git `output`. */
export type GitOperationResponse = GitApiErrorResponse & {
  success?: boolean;
  output?: string;
};

/** Response of the single-file diff endpoints (`/diff`, `/branch-diff/file`): the shared error fields plus the unified `diff` text with its headers stripped. */
export type GitFileDiffResponse = GitApiErrorResponse & {
  diff?: string;
};

/** One file the working copy changed relative to the compare base's merge base, as listed by the branch-diff endpoint; `oldPath` is only set for renames. */
export type GitBranchDiffFile = {
  path: string;
  oldPath?: string;
  status: FileStatusCode;
};

/** Payload of the branch-diff endpoint: the requested `base`, the merge-base sha it resolved to and the changed `files`, or the shared error fields plus a stable `code` (e.g. `GIT_NO_MERGE_BASE`) when the base cannot be compared. */
export type GitBranchDiffResponse = GitApiErrorResponse & {
  base?: string;
  mergeBase?: string;
  files?: GitBranchDiffFile[];
  code?: string;
};

/** One git worktree as reported by the worktrees API, including its branch, ahead/behind counts and the linked project used to open it. */
export type WorktreeInfo = {
  path: string;
  branch: string | null;
  headSha: string | null;
  isMain: boolean;
  isCurrent: boolean;
  isLocked: boolean;
  isDetached: boolean;
  /** Git has registered this worktree but its directory is gone; it cannot be opened or inspected. */
  isPrunable: boolean;
  changedFileCount: number;
  ahead: number;
  behind: number;
  lastCommitSubject: string | null;
  lastCommitDate: string | null;
  linkedProjectId: string | null;
  linkedProjectArchived: boolean;
};

/** Choices made in the merge-worktree dialog (squash, commit message and whether to remove the worktree afterwards), passed straight to the merge request. */
export type MergeWorktreeOptions = {
  squash: boolean;
  message: string;
  removeAfterMerge: boolean;
};

/** Choices made in the remove-worktree dialog (force removal and whether to delete the worktree's branch), passed straight to the remove request. */
export type RemoveWorktreeOptions = {
  force: boolean;
  deleteBranch: boolean;
};

/** Pre-computed lane geometry for one row of the history commit graph, telling the graph strip which rails to draw above, through and below that commit's dot. */
export type CommitGraphRow = {
  /** Lane the commit dot sits in. */
  nodeLane: number;
  /** Total lanes visible in this row — determines the strip width. */
  laneCount: number;
  /** A line arrives at the node from the row above (some child expects this commit). */
  hasTopContinuation: boolean;
  /** The node's own lane continues below toward its first parent. */
  hasParentContinuation: boolean;
  /** Extra top lanes that merge into the node (multiple children / branch tips joining). */
  inbound: number[];
  /** Bottom lanes branching out of the node toward its extra parents (merge commits). */
  outbound: number[];
  /** Lanes whose lines pass straight through this row untouched. */
  passThrough: number[];
  /** Every lane still active below this row — rails continue through expanded content. */
  bottomLanes: number[];
};

// ---------------------------

//----------------- MCP SERVERS ------------

/** The LLM provider whose MCP server configuration is being read or written; use it to key provider-specific MCP capabilities such as supported scopes and transports. */
export type McpProvider = LLMProvider;



/** A plain string-to-string map used for the MCP environment variables and HTTP headers that are edited as `KEY=value` lines and sent as objects. */
export type KeyValueMap = Record<string, string>;

// Internal MCP shape; `projectId` replaces the legacy `name` field from the
// projectName → projectId migration.
export type McpProject = {
  projectId: string;
  displayName?: string;
  fullPath?: string;
  path?: string;
};

/** One MCP server as it is currently configured for a provider, as returned by the MCP API and rendered in the settings server list. */
export type ProviderMcpServer = {
  provider: McpProvider;
  name: string;
  scope: McpScope;
  transport: McpTransport;
  command?: string;
  args?: string[];
  env?: KeyValueMap;
  cwd?: string;
  url?: string;
  headers?: KeyValueMap;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: KeyValueMap;
  workspacePath?: string;
  projectName?: string;
  projectDisplayName?: string;
};

/** The complete editable state of the MCP server form, covering the structured connection fields and the raw JSON import text; convert it with createMcpPayloadFromForm before sending it to the API. */
export type McpFormState = {
  name: string;
  scope: McpScope;
  workspacePath: string;
  transport: McpTransport;
  command: string;
  args: string[];
  env: KeyValueMap;
  cwd: string;
  url: string;
  headers: KeyValueMap;
  envVars: string[];
  bearerTokenEnvVar: string;
  envHttpHeaders: KeyValueMap;
  importMode: McpImportMode;
  jsonInput: string;
};

/** The request body sent when creating or updating a provider's MCP server, built from McpFormState so only the fields valid for the chosen transport are included. */
export type UpsertProviderMcpServerPayload = {
  name: string;
  scope: McpScope;
  transport: McpTransport;
  workspacePath?: string;
  command?: string;
  args?: string[];
  env?: KeyValueMap;
  cwd?: string;
  url?: string;
  headers?: KeyValueMap;
  envVars?: string[];
  bearerTokenEnvVar?: string;
  envHttpHeaders?: KeyValueMap;
};

/** Whether the MCP server form is being filled in field by field or pasted in as raw JSON, which selects the form's input mode. */
type McpImportMode = 'form' | 'json';

// ---------------------------

//----------------- PLUGINS ------------

/** An installed CloudCLI plugin's manifest and runtime status (entry point, slot, permissions, enabled and server-running flags); always import this type explicitly from `@/shared/types`, because `Plugin` is also a DOM global and an unimported reference silently resolves to that instead. */
export type Plugin = {
  name: string;
  displayName: string;
  version: string;
  description: string;
  author: string;
  icon: string;
  type: 'react' | 'module';
  slot: 'tab' | 'permission-card';
  entry: string;
  server: string | null;
  permissions: string[];
  /** Tool names, or prefixes ending in `*`, whose chat rows this plugin renders via its module's `renderTool`. */
  toolRenderers?: string[];
  /** Provider ids (or `*`) whose pending tool-approval cards mount this plugin when `slot` is `permission-card`. */
  permissionCardProviders?: string[];
  enabled: boolean;
  serverRunning: boolean;
  dirName: string;
  repoUrl: string | null;
};

// ---------------------------

//----------------- PROJECT CREATION WIZARD ------------

/** The one-based index of the step currently shown by the project-creation wizard: 1 configures the workspace, 2 reviews it before creation. */
export type WizardStep = 1 | 2;

/** How the project-creation wizard authenticates a GitHub clone: reuse a 'stored' credential, enter a 'new' token, or use 'none' and rely on public access or an SSH key. */
export type TokenMode = 'stored' | 'new' | 'none';

/** One filesystem directory returned by the browse-filesystem endpoint, used to populate workspace-path autocomplete and the folder browser. */
export type FolderSuggestion = {
  name: string;
  path: string;
  type?: string;
};

/** A stored GitHub token credential as returned by the credentials endpoint, listed so the user can pick which token authenticates a clone. */
export type GithubTokenCredential = {
  id: number;
  credential_name: string;
  is_active: boolean;
};

/** The full set of user-entered values carried across the project-creation wizard's steps, owned by ProjectCreationWizard and passed down to each step. */
export type WizardFormState = {
  workspacePath: string;
  githubUrl: string;
  tokenMode: TokenMode;
  selectedGithubToken: string;
  newGithubToken: string;
};

// ---------------------------

//----------------- PROJECT WORKSPACE ------------

/** The shared WebSocket connection and its send function, threaded through the workspace tree so descendants can exchange live session messages. */
export type RealtimeProps = {
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
};

/** Everything the project workspace shell and its regions need from the route: the realtime connection plus the current viewport mode and the router's navigate function. */
export type ProjectWorkspaceShellProps = RealtimeProps & {
  isMobile: boolean;
  navigate: NavigateFunction;
};

// ---------------------------

//----------------- PROVIDER AUTHENTICATION ------------

/** Reported by the server when an ANTHROPIC_API_KEY / ANTHROPIC_AUTH_TOKEN is taking precedence over a still-valid `claude /login` subscription, so every request is billed pay-as-you-go to the key; says which variable won, where it was found (the fix differs: restart after unsetting a process env var, or edit the `env` block of ~/.claude/settings.json) and the bypassed account's email when the credentials file records one. Rendered as a warning by the settings account view. */
export type ProviderAuthSubscriptionOverride = {
  variable: 'ANTHROPIC_API_KEY' | 'ANTHROPIC_AUTH_TOKEN';
  source: 'process_env' | 'settings_file';
  subscriptionEmail: string | null;
};

/** Sign-in state of one LLM provider CLI - whether it is authenticated, the account email and method, plus in-flight loading and error state - polled by the provider-auth module and rendered by the settings and onboarding account views. `subscriptionOverride` is only present when an API key is bypassing a valid subscription login. */
export type ProviderAuthStatus = {
  /** Whether the CLI binary is installed on this host. */
  installed: boolean;
  /** Version of the CLI the provider runs, as its `--version` printed it, or null when it is not installed or printed no version. Present once the server has answered. */
  installedVersion?: string | null;
  authenticated: boolean;
  email: string | null;
  method: string | null;
  error: string | null;
  /**
   * Backend-suggested login command for the terminal login modal. Only
   * providers needing a resolved engine path (zcode) provide it; the modal
   * falls back to its static per-provider command when null.
   */
  loginCommand: string | null;
  loading: boolean;
  subscriptionOverride?: ProviderAuthSubscriptionOverride;
  /** Antigravity-only local credential or passive ACP handshake evidence. */
  antigravityAccount?: {
    state: 'stored' | 'verified' | 'auth_required' | 'unknown';
    tier?: string;
    observedAt?: number;
  };
};

/** The authentication state of every CLI provider at once, keyed by LLMProvider, so onboarding and settings can render each provider's connected, loading and error state from one object returned by useProviderAuthStatus. */
export type ProviderAuthStatusMap = Record<LLMProvider, ProviderAuthStatus>;

// ---------------------------

//----------------- QUICK SETTINGS PANEL ------------

/** Identifier of a boolean user preference exposed in the quick settings panel; use it as the key when reading or writing one preference. */
export type PreferenceToggleKey =
  | 'showRawParameters'
  | 'showThinking'
  | 'sendByCtrlEnter'
  | 'voiceEnabled';

/** The full set of quick settings booleans keyed by PreferenceToggleKey, held together so the panel can read every toggle from one object. */
export type QuickSettingsPreferences = Record<PreferenceToggleKey, boolean>;

/** Which content area the quick settings panel is showing: 'settings' (preference toggles) or 'commands' (slash-command list); persisted with the pin state and used by the tab bar and the panel view. */
export type QuickSettingsTab = 'settings' | 'commands';

/** Inline style for the quick settings drag handle, produced by the drag hook from the stored handle position and applied by the handle component. */
export type QuickSettingsHandleStyle = CSSProperties;

// ---------------------------

//----------------- SETTINGS ------------

/** The per-provider agent context the agents settings tab builds once and hands to each of its sections. */
export type AgentContextByProvider = Record<AgentProvider, AgentContext>;

/** The per-provider data the agents settings tab hands to its sections: that provider's auth status and the callback that starts its login flow. */
export type AgentContext = {
  authStatus: ProviderAuthStatus;
  onLogin: () => void;
};

/** Identifier of a top-level section in the settings dialog; use it whenever a tab is stored, compared or requested so deep links, the sidebar and the command palette all agree on the same set of names. */
export type SettingsMainTab = 'agents' | 'bots' | 'sessions' | 'appearance' | 'git' | 'api' | 'voice' | 'browser' | 'scheduled' | 'executions' | 'notifications' | 'plugins' | 'diagnostics' | 'about';

/** The coding-agent CLI a settings screen is configuring, aliasing LLMProvider so agent-scoped settings read as being about an agent rather than a chat model. */
export type AgentProvider = LLMProvider;

/** One category of per-agent configuration in the agents settings tab (account, permissions, MCP servers or skills); use it to key which panel the tab renders. */
export type AgentCategory = 'account' | 'permissions' | 'mcp' | 'skills';

/** How much Codex may do without asking, from prompting on every edit to bypassing permission checks entirely; persisted as the Codex agent's permission setting. */
export type CodexPermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions';

/** A project as the settings dialog needs it - a required identifier in `name` plus optional display name and paths - passed down to the MCP and skills panels so they can scope configuration to a project. */
export type AgentSettingsProject = {
  name: string;
  displayName?: string;
  fullPath?: string;
  path?: string;
};

/** Claude's persisted permission settings: the default permission mode new sessions start in and the allowed and disallowed tool patterns; read and written as one unit by the settings controller. */
export type ClaudePermissionsState = {
  permissionMode: PermissionMode;
  allowedTools: string[];
  disallowedTools: string[];
};

/** One of the Claude CLI's own settings files (the user's ~/.claude/settings.json or the administrator-managed file) and the permission rules it adds on top of ClaudePermissionsState; served read-only by the server, never edited in the app. `missing` and `invalid` files carry empty rule lists. */
export type ClaudeSettingsPermissionSource = {
  scope: 'user' | 'managed';
  path: string;
  status: 'ok' | 'missing' | 'invalid';
  allow: string[];
  deny: string[];
  ask: string[];
};

/** The user's notification settings, grouped into delivery channels (in-app, web push, desktop, sound) and the events that trigger them; mirrors the payload of the notification preferences API. */
export type NotificationPreferencesState = {
  channels: {
    inApp: boolean;
    webPush: boolean;
    desktop: boolean;
    sound: boolean;
  };
  events: {
    actionRequired: boolean;
    stop: boolean;
    error: boolean;
  };
};

/** Cursor's persisted permission settings: the allowed and disallowed command patterns and whether permission prompts are skipped; read and written as one unit by the settings controller. */
export type CursorPermissionsState = {
  allowedCommands: string[];
  disallowedCommands: string[];
  skipPermissions: boolean;
};

/** The code editor display preferences shown in the appearance tab (word wrap, minimap, line numbers and font size), stored together as one server-backed `codeEditorSettings` preference. */
export type CodeEditorSettingsState = {
  wordWrap: boolean;
  showMinimap: boolean;
  lineNumbers: boolean;
  fontSize: string;
};

// ---------------------------

//----------------- SETTINGS CREDENTIALS ------------

/** One stored CloudCLI API key as the server returns it, in snake_case, including its masked key, creation and last-used timestamps and active flag; render it, do not rebuild it. */
export type ApiKeyItem = {
  id: string;
  key_name: string;
  api_key: string;
  created_at: string;
  last_used?: string | null;
  is_active: boolean;
};

/** A freshly issued API key in camelCase, the only time the full secret is available; show it once and then fall back to the stored ApiKeyItem. */
export type CreatedApiKey = {
  id: string;
  keyName: string;
  apiKey: string;
  createdAt?: string;
};

/** One stored GitHub credential as the server returns it, in snake_case, carrying its name, optional description, creation timestamp and active flag - never the token itself. */
export type GithubCredentialItem = {
  id: string;
  credential_name: string;
  description?: string | null;
  created_at: string;
  is_active: boolean;
};

// ---------------------------

//----------------- SHELL ------------

/** Identifies whether a terminal instance opens an interactive project shell, runs an explicit one-shot command, or launches/resumes a provider Agent CLI. */
export type ShellLaunchMode = 'interactive' | 'command' | 'agent';

/** Exit details reported by the `/shell` websocket when the underlying PTY process terminates. */
export type ShellExitState = {
  exitCode: number;
  signal: number | null;
};

/** Sticky modifier key flags armed from the mobile terminal TouchBar and consumed by the next virtual or hardware keystroke. */
export type ShellModifiers = {
  ctrl: boolean;
  alt: boolean;
  shift: boolean;
};

/** Point-in-time identity of the connected PTY target captured before asynchronous clipboard operations so delayed resolves never cross projects or reconnects. */
export type ShellTargetSnapshot = {
  projectKey: string;
  mode: ShellLaunchMode;
  socket: WebSocket;
  generation: number;
};

/** Modal state queued by the terminal paste gateway when clipboard text needs multiline/control-character review or native manual paste fallback. */
export type ShellPendingPasteState =
  | {
      kind: 'confirm';
      text: string;
      bracketedPasteMode: boolean;
      snapshot: ShellTargetSnapshot;
    }
  | {
      kind: 'manual';
      reason: 'permission-denied' | 'empty-clipboard' | 'image-rejected';
      bracketedPasteMode: boolean;
      snapshot: ShellTargetSnapshot;
    };

/** Paginated slice of the active xterm scrollback buffer displayed inside the native text-selection copy overlay. */
export type ShellCopyBufferSnapshot = {
  totalLines: number;
  loadedFrom: number;
  text: string;
  pages: number;
};

/** Imperative terminal interaction callbacks bridged from Shell into useShellTerminal without re-creating the xterm instance on state changes. */
export type ShellTerminalInteractionHandlers = {
  onTerminalData?: (
    data: string,
    isComposing: boolean,
    applicationCursorKeysMode: boolean,
  ) => void;
  onNativePaste?: (event: ClipboardEvent) => void;
  onLongPressCopy?: () => void;
  onOscClipboardWrite?: (text: string) => void;
  onTerminalBlur?: (relatedTarget: HTMLElement | null) => void;
};

/** Imperative touch-gesture and scroll-lock controller attached to a mounted xterm container. */
export type ShellTouchScrollController = {
  isAtBottom: () => boolean;
  inTouchFocusWindow: () => boolean;
  recordUserTouchFocus: () => void;
  notifyOutputReceived: () => void;
  scrollToBottom: () => void;
  dispose: () => void;
};

// ---------------------------

//----------------- SIDEBAR ------------

/** The complete project-list state and callback bundle the sidebar assembles once and threads down through its project list, project rows and session rows. */
/**
 * What a session row needs to draw its state and act on the session, named once
 * so the two lists that render a row — Projects and Conversations — cannot fall
 * out of step, and so a call site passes one prop instead of nine.
 *
 * SidebarProjectListProps composes it rather than restating it; it was already
 * carrying every member.
 */
export type SessionRowActions = {
  /** The rename currently open anywhere in the sidebar, or null. */
  activeRename: ActiveSidebarRename | null;
  /** Sessions with a run in flight or background work: they count as running; the former also show a spinner and hide destructive actions. */
  activeSessions: ReadonlySet<string>;
  /** The subset of `activeSessions` that only has background tasks running, which show the purple dot instead of the spinner. */
  backgroundSessionIds: ReadonlySet<string>;
  /** Sessions waiting on the user, which show the amber dot. */
  attentionSessionIds: ReadonlySet<string>;
  onRenameDraftChange: (draft: string) => void;
  onStartEditingSession: (projectId: string, sessionId: string, initialName: string) => void;
  onCancelEditingSession: () => void;
  onSaveEditingSession: (projectId: string, sessionId: string, summary: string, provider: LLMProvider) => void;
  onDeleteSession: (sessionId: string, sessionTitle: string) => void;
  /** Archives the session right away; it stays restorable from the archive list. */
  onArchiveSession: (sessionId: string) => void;
  /** Branches a session into an independent one. Rows hide it for providers that cannot. */
  onForkSession?: (session: SessionWithProvider) => void;
  /** Pins or unpins a session; pinned sessions sit at the top of every sidebar list. */
  onSetSessionPinned?: (sessionId: string, isPinned: boolean) => void;
};

export type SidebarProjectListProps = SessionRowActions & {
  /** Running supplies its complete eligible slice; only Projects augments it with off-page pins. */
  includeOffPagePins?: boolean;
  projects: Project[];
  filteredProjects: Project[];
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  isLoading: boolean;
  loadingProgress: LoadingProgress | null;
  isProjectExpanded: (projectId: string) => boolean;
  initialSessionsLoaded: Set<string>;
  currentTime: Date;
  deletingProjects: Set<string>;
  getProjectSessions: (project: Project) => SessionWithProvider[];
  onLoadMoreSessions: (projectId: string) => void;
  loadingMoreProjects: Set<string>;
  isProjectStarred: (projectId: string) => boolean;
  onToggleProject: (projectId: string) => void;
  onProjectSelect: (project: Project) => void;
  onToggleStarProject: (projectId: string) => void;
  onStartEditingProject: (project: Project) => void;
  onCancelEditingProject: () => void;
  onSaveProjectName: (projectId: string, nextName: string) => void;
  onDeleteProject: (project: Project) => void;
  onSessionSelect: (session: SessionWithProvider, projectName: string) => void;
  onNewSession: (project: Project) => void;
  /** The project whose session list is in bulk-selection mode and the rows ticked in it, or null while no list is selecting. */
  sessionSelection: SidebarSessionSelection | null;
  /** Enters bulk-selection mode for one project, or replaces its ticked rows (used by "Select all" and "Clear"). */
  onSetSessionSelection: (selection: SidebarSessionSelection) => void;
  /** Ticks or unticks one row; takes the owning projectId so a memoized row can bind itself without a per-row closure. */
  onToggleSessionSelected: (projectId: string, sessionId: string) => void;
  /** Leaves bulk-selection mode, discarding the ticked rows. */
  onCancelSessionSelection: () => void;
  /** Opens the bulk delete confirmation for the ids the list resolved as still deletable. */
  onDeleteSelectedSessions: (sessionIds: string[]) => void;
  t: TFunction;
};

/** Active panel tab inside the sidebar's global Tasks Hub dialog (`scheduled` or `executions`). */
export type SidebarTasksHubTab = 'scheduled' | 'executions';

/** Persistent Bots tab list data and view filters held by `useSidebarController` and consumed by `SidebarBotsList` so tab switches preserve state without re-showing the loading spinner. */
export type SidebarBotsListState = {
  bots: BotSummary[];
  loading: boolean;
  error: string | null;
  reload: () => Promise<void>;
  includeArchived: boolean;
  onIncludeArchivedChange: (next: boolean) => void;
  expandedBotIds: ReadonlySet<string>;
  onExpandedBotIdsChange: (updater: (prev: Set<string>) => Set<string>) => void;
};

/**
 * The colour theme the user selected, persisted as the `theme` preference.
 *
 * `light` and `dark` pin the appearance; `system` follows the operating
 * system's light/dark setting and keeps following it while the app is open.
 * `system` is the default, and is also what an unrecognised stored value
 * resolves to.
 */
export type ThemeMode = 'light' | 'dark' | 'system';

/** The ordering applied to the project list, either alphabetically by name or by most recent activity, persisted alongside the user's appearance settings. */
export type ProjectSortOrder = 'name' | 'date';

/** Which list the sidebar is currently showing: projects, bots, conversation search results, running sessions or archived items. */
export type SidebarSearchMode = 'projects' | 'bots' | 'conversations' | 'running' | 'archived';

/** A Project narrowed to the archived state so archived entries can be listed and restored without being mistaken for active projects. */
export type ArchivedProjectListItem = Project & { isArchived: true };

/** A ProjectSession whose LLM provider has been resolved into the required __provider field, so list rendering never has to re-derive it. */
export type SessionWithProvider = ProjectSession & {
  __provider: LLMProvider;
};

/** One archived session as returned by the archive API, carrying its own project identity because the owning project may itself be archived. */
export type ArchivedSessionListItem = {
  sessionId: string;
  provider: LLMProvider;
  projectId: string | null;
  projectPath: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  createdAt: string | null;
  updatedAt: string | null;
  lastActivity: string | null;
  isProjectArchived: boolean;
  /** Owning project Bot id when this session belongs to a Bot; null for plain sessions. */
  botId?: string | null;
  /** IM platform bound through an active IM conversation; absent/null for non-IM sessions. */
  imChannelType?: ImPlatform | null;
  /** Scheduled job this session belongs to; absent/null for unrelated sessions. */
  scheduledJobId?: string | null;
};

/** The subset of archived-session fields needed to render a recent-conversations row and reopen the session it points at. */
export type RecentConversationListItem = Pick<
  ArchivedSessionListItem,
  'sessionId' | 'provider' | 'projectId' | 'projectDisplayName' | 'sessionTitle' | 'lastActivity' | 'botId' | 'imChannelType' | 'scheduledJobId'
> & {
  /** True when the user pinned the session; the feed lists pinned rows first. */
  isPinned?: boolean;
};

/** Pin summaries include canonical ancestry so Projects can attach forks outside the loaded page. */
export type PinnedConversationListItem = RecentConversationListItem & Pick<ProjectSession, 'forkedFromSessionId' | 'forkAncestors'>;

/**
 * The rename the sidebar currently has open, if any.
 *
 * One value rather than two id/draft pairs, so a project and a session cannot
 * both be mid-rename, and rows can be handed a resolved `isEditing` instead of
 * the raw id — a keystroke then only invalidates the row being renamed.
 *
 * A session rename carries the project that owns it so SidebarProjectList can
 * decide in O(1) which project row the draft belongs to. Without it every row
 * has to be handed the whole value and a keystroke invalidates all of them.
 */
export type ActiveSidebarRename =
  | { target: 'project'; id: string; draft: string }
  | { target: 'session'; id: string; projectId: string; draft: string };

/**
 * The sidebar's pending delete confirmation. One value rather than a pair of
 * nullable states, so a project dialog and a session dialog cannot both be
 * open — they are portalled at the same z-index and would stack. The project
 * variant carries the session count the dialog warns with. `isArchived` on
 * both variants hides the archive-only option: an already-archived item can
 * only be restored or deleted permanently.
 */
export type PendingSidebarDeletion =
  | { kind: 'project'; project: Project; sessionCount: number; isArchived: boolean }
  | { kind: 'session'; sessionId: string; sessionTitle: string; isArchived: boolean }
  | { kind: 'sessions'; sessionIds: string[] };

// Retained as `name` for backwards compatibility with existing settings
// consumers; the value is populated from `projectId` by normalizeProjectForSettings.
export type SettingsProject = {
  name: string;
  displayName: string;
  fullPath: string;
  path?: string;
};

// ---------------------------

//----------------- SIDEBAR SEARCH ------------

/** Full result set of a conversation search, combining per-project message matches, session-title matches, the total match count and the query that produced them. */
export type ConversationSearchResults = {
  results: ConversationProjectResult[];
  titleResults: SessionTitleSearchResult[];
  totalMatches: number;
  query: string;
};

/** Progress of an in-flight conversation search, reported as the number of projects scanned out of the total so the UI can show how far the scan has got. */
export type SearchProgress = {
  scannedProjects: number;
  totalProjects: number;
};

/** One session whose title matched a conversation search, carrying enough project and session identity to open that session directly. */
export type SessionTitleSearchResult = {
  sessionId: string;
  provider: string;
  projectId: string | null;
  projectDisplayName: string;
  sessionTitle: string;
  lastActivity: string | null;
};

/** All conversation matches found inside a single project during a search, grouped so the results can be rendered under one project heading. */
export type ConversationProjectResult = {
  // Emitted by the provider search service so the sidebar can map a
  // match back to the Project in its current state by projectId.
  projectId: string | null;
  projectName: string;
  projectDisplayName: string;
  sessions: ConversationSession[];
};

/** One session within a ConversationProjectResult, pairing the session's summary with the individual message matches found in it. */
type ConversationSession = {
  sessionId: string;
  sessionSummary: string;
  provider?: string;
  matches: ConversationMatch[];
};

/** A single matching message from a conversation search, holding the author role, the surrounding snippet and the ranges to highlight inside that snippet. */
type ConversationMatch = {
  role: string;
  snippet: string;
  highlights: SnippetHighlight[];
  timestamp: string | null;
  provider?: string;
  messageUuid?: string | null;
};

/** A start/end character range within a search-result snippet that should be visually marked as the matched text. */
type SnippetHighlight = {
  start: number;
  end: number;
};

// ---------------------------

//----------------- PROVIDER SKILLS ------------

/** The LLM provider whose skills are being listed, uploaded or deleted; use it to target the provider-specific skills endpoints. */
export type SkillsProvider = LLMProvider;

/** Where a skill was discovered - the user's home directory, a project, a plugin, the repository, an admin location, or the built-in system set - used to group, order and label skills and to decide whether one can be deleted. */
export type SkillsScope = 'user' | 'project' | 'plugin' | 'repo' | 'admin' | 'system';

/** A project workspace whose skills can be listed or added to, identified by `projectId` with optional display name and path; passed into the skills settings UI as the list of selectable project scopes. */
export type SkillsProject = {
  projectId: string;
  displayName?: string;
  fullPath?: string;
  path?: string;
};

/** One skill available to a provider, carrying its slash command, description, originating scope and source path plus the owning plugin or project when it came from one. */
export type ProviderSkill = {
  provider: SkillsProvider;
  name: string;
  description: string;
  command: string;
  scope: SkillsScope;
  sourcePath: string;
  pluginName?: string;
  pluginId?: string;
  projectDisplayName?: string;
  projectPath?: string;
};

/** One skill to upload, holding its SKILL.md content, the directory and file names to write it under, and any accompanying base64-encoded support files. */
export type ProviderSkillCreateEntryPayload = {
  content: string;
  directoryName?: string;
  fileName?: string;
  files?: Array<{
    relativePath: string;
    content: string;
    encoding: 'base64';
  }>;
};


// ─── Fork additions consolidated from src/types/app, chat/types, settings/types ───
/** The four permission modes every plan-and-edit engine accepts: prompt for everything (default), auto-approve edits, read-only plan agent, or skip every check. Each provider alias below names the engine whose setting stores it. */
export type SessionScopedPermissionMode = 'default' | 'acceptEdits' | 'plan' | 'bypassPermissions';

/** How much Google Antigravity may do without asking; the settings dialog stores it under `antigravityPermissions`. */
export type AntigravityPermissionMode = SessionScopedPermissionMode;

/** How much OpenCode may do without asking; the settings dialog stores it under `opencodePermissions` and the OpenCode runtime maps it onto the plan agent and per-action ask rules. */
export type OpencodePermissionMode = SessionScopedPermissionMode;

/** How much ZCode may do without asking; the settings dialog stores it under `zcodePermissions`. */
export type ZcodePermissionMode = SessionScopedPermissionMode;

export type AuthStatus = ProviderAuthStatus;

export type ChatInterfaceProps = {
  isActive: boolean;
  selectedProject: Project | null;
  selectedSession: ProjectSession | null;
  ws: WebSocket | null;
  sendMessage: (message: unknown) => void;
  onFileOpen?: (filePath: string, diffInfo?: any) => void;
  onInputFocusChange?: (focused: boolean) => void;
  onSessionProcessing?: MarkSessionProcessing;
  onSessionIdle?: MarkSessionIdle;
  processingSessions?: SessionActivityMap;
  onNavigateToSession?: (targetSessionId: string, options?: SessionNavigationOptions) => void;
  /** Opens a blank new session in a project, as the sidebar's New Session does; present when a quote may be taken into one. */
  onStartNewSession?: (project: Project) => void;
  /** The session id the route names, when it names one; see `routeSessionId` on the composer. */
  routeSessionId?: string | null;
  onSessionEstablished?: (sessionId: string, context: SessionEstablishedContext) => void;
  onShowSettings?: () => void;
  showRawParameters?: boolean;
  showThinking?: boolean;
  sendByCtrlEnter?: boolean;
  externalMessageUpdate?: number;
  newSessionTrigger?: number;
  /** Whether the scheduled-tasks feature is on; gates the composer's repeat entry. */
  scheduledJobsEnabled?: boolean;
  onViewTasks?: () => void;
}

export type Provider = LLMProvider;

export type SaveStatus = 'success' | 'error' | null;

export type SetState<T> = (value: T | ((prev: T) => T)) => void;

export type SettingsProps = {
  isOpen: boolean;
  onClose: () => void;
  projects?: SettingsProject[];
  initialTab?: string;
};

export type SettingsStoragePayload = {
  claude: ClaudePermissionsState & { projectSortOrder: ProjectSortOrder; lastUpdated: string };
  cursor: CursorPermissionsState & { lastUpdated: string };
  codex: { permissionMode: CodexPermissionMode; lastUpdated: string };
  antigravity: { permissionMode: AntigravityPermissionMode; lastUpdated: string };
  zcode: { permissionMode: ZcodePermissionMode; lastUpdated: string };
};

export type SubagentChildTool = {
  toolId: string;
  toolName: string;
  toolInput: unknown;
  toolResult?: ToolResult | null;
  timestamp: Date;
}

// ---------------------------
//----------------- DIAGNOSTICS ------------

/**
 * Snapshot of the session's active live turn overlay, when one exists.
 * Used by `useSessionStore` and `diagnosticsReport` to report timeline ownership.
 */
export type TimelineLiveOverlaySnapshot = {
  ownership: 'full_turn' | 'tail_append';
  phase: 'running' | 'settling';
  baseServerRowId: string | null | undefined;
  settleAttempts: number;
  isBackgroundReport: boolean;
  rows: NormalizedMessage[];
};

/**
 * What the chat timeline was holding for one session when a diagnostics report
 * was taken.
 *
 * The timeline separates persisted history (`serverMessages`), the single
 * active or settling live turn (`liveOverlay`), and never-persisted local
 * notices (`ephemeralNotices`).
 *
 * Produced by the chat module's session store, consumed by the diagnostics
 * report builder.
 */
export type TimelineSnapshot = {
  serverMessages: NormalizedMessage[];
  liveOverlay: TimelineLiveOverlaySnapshot | null;
  ephemeralNotices: NormalizedMessage[];
};

/**
 * One finished run as the server recorded it, mirroring the backend's
 * `RunOutcome`.
 *
 * `reason` is the field worth reading: it is what separates "the user pressed
 * stop" from "the engine went away", which the engine's own transcript cannot
 * distinguish after the fact.
 */
export type RunOutcomeRecord = {
  sessionId: string;
  provider: string;
  reason: string;
  exitCode: number;
  startedAtIso: string;
  endedAtIso: string;
  durationMs: number;
  eventCount: number;
  lastSeq: number;
};

//----------------- SIGNED IMAGE MEDIA ------------
/** 前后端共用的持久图片引用与临时签名响应。 */
export type { SignedMediaSource, SignedMediaRequest, SignedMediaResult } from '@shared/protocol/signedMedia';
/** 签名图片加载失败原因，驱动图片占位与重试 UI；useSignedMedia 对外暴露。 */
export type SignedMediaFailure = 'unauthorized' | 'forbidden' | 'notFound' | 'failed' | 'decode';

//----------------- PATH EXISTENCE PROBE ------------
/** 前后端共用的本地路径可读性探测契约。 */
export type { PathExistenceKind, PathExistenceRequest, PathExistenceResult } from '@shared/protocol/pathExistence';

//----------------- MARKDOWN AST NODE ------------
/** remark 引用转换插件（聊天模块）读写的最小 Markdown 节点形状，只声明插件用到的字段。 */
export type MarkdownNode = {
  type: string;
  value?: string;
  url?: string;
  children?: MarkdownNode[];
};

//----------------- BROWSER USE ------------
/** Browser 面板的会话形状（监控列表与遥控视图共用），字段对齐 server/modules/browser-use 的公开会话。 */
export type BrowserUseSession = {
  id: string;
  status: 'ready' | 'stopped' | 'unavailable';
  url: string | null;
  title: string | null;
  screenshotDataUrl: string | null;
  createdAt: string;
  updatedAt: string;
  lastAction: string | null;
  message: string | null;
  createdBy: 'agent' | 'manual';
  profileName: string | null;
  viewport: {
    width: number;
    height: number;
  } | null;
  cursor: {
    x: number;
    y: number;
    actor: 'agent' | 'user';
  } | null;
};

// ---------------------------

//----------------- EXECUTION ORCHESTRATION ------------

/** Lifecycle state of a unified execution task. */
export type ExecutionTaskState =
  | 'queued'
  | 'preparing'
  | 'running'
  | 'waiting_approval'
  | 'succeeded'
  | 'failed'
  | 'cancelled'
  | 'interrupted';

/** Objective Git and reply summary captured when a task settles. */
export type ExecutionTaskSummary = {
  headCommitSha: string | null;
  commitsAhead: number | null;
  uncommittedFilesCount: number | null;
  diffStat: string;
  responseExcerpt: string;
};

/** View shape returned by `/api/executions` for one orchestrated task. */
export type ExecutionTaskView = {
  promptPreview: string;
  approval?: { id: string; action: 'postCreate' | 'merge' | 'cleanup'; details: string };
  taskId: string;
  requestId: string;
  callerType: 'external' | 'session' | 'ui';
  coordinatorSessionId: string | null;
  batchId: string | null;
  projectPath: string;
  workspaceMode: 'worktree' | 'inplace';
  cwd: string;
  worktreePath: string | null;
  worktreeBranch: string | null;
  baseBranch: string | null;
  baseCommitSha: string | null;
  worktreeCreated: boolean;
  worktreeCleanedAt: string | null;
  provider: string;
  model: string;
  effort: string | null;
  permissionMode: string;
  workerSessionId: string | null;
  notifyMode: 'each' | 'batch' | 'none';
  state: ExecutionTaskState;
  stopConfirmed: boolean;
  currentRunId: string | null;
  lastHeadCommitSha: string | null;
  summary: ExecutionTaskSummary | null;
  error: string | null;
  createdAt: string;
  startedAt: string | null;
  endedAt: string | null;
  updatedAt: string;
};

/** Callback outbox entry returned by `/api/executions/callbacks`. */
export type ExecutionCallbackItem = {
  callbackId: string;
  taskId: string | null;
  runId: string | null;
  batchId: string | null;
  coordinatorSessionId: string;
  payload: unknown;
  status: string;
  attempts: number;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
};

/** Capability row returned by `/api/executions/capabilities`. */
export type ExecutionProviderCapability = {
  provider: string;
  installed: boolean;
  supportsTaskExecution: boolean;
  supportsCoordinator: boolean;
  maxConcurrency: number | null;
  active: number;
  queued: number;
  models: string[];
  defaultModel: string | null;
};

/** Settings persisted at `/api/settings/execution`. */
export type ExecutionSettings = {
  enabled: boolean;
  allowWorktreePostCreate: boolean;
  globalConcurrencyLimit: number;
  taskTimeoutSec: number;
};

// ---------------------------

//----------------- MULTI-INSTANCE BOTS ------------

/** Lifecycle state of a project-scoped Bot (`active` or read-only `archived`). */
export type BotStatus = 'active' | 'archived';

/** Structured L1 working state (strictly capped at 2048 UTF-8 bytes serialized JSON). */
export type BotWorkingState = {
  activeGoals: string[];
  blockers: string[];
  nextWakeupNote: string;
};

/** Lifecycle status of an item on a Bot's single-source-of-truth workbench agenda. */
export type BotAgendaStatus = 'waiting_user' | 'active' | 'completed' | 'dropped';

/** One chronological check or status-transition log entry attached to a Bot agenda item. */
export type BotAgendaEvent = {
  seq: number;
  itemId: string;
  version: number;
  at: number;
  kind: string;
  summary: string;
  nextCheckAt: number | null;
  sessionId: string | null;
  unread: boolean;
  delivery: string;
};

/** One atomic goal, user-decision blocker, or resolved item displayed in the read-only Bot workbench. */
export type BotAgendaItem = {
  id: string;
  botId: string;
  title: string;
  status: BotAgendaStatus;
  detail: string;
  checkCriteria: string;
  nextCheckAt: number | null;
  checkIntervalMinutes: number;
  stopAt: number | null;
  resolutionNote: string;
  decisionMemoryId: string | null;
  sourceSessionId: string | null;
  version: number;
  failureCount: number;
  lastError: string;
  createdAt: number;
  updatedAt: number;
  resolvedAt: number | null;
  events: BotAgendaEvent[];
};

/** Complete read-only workbench agenda payload returned by `GET /api/bots/:botId/agenda`. */
export type BotAgendaBoard = {
  schedulerEnabled: boolean;
  now: number;
  settings: {
    enabled: boolean;
    timezone: string;
    checkSessionId: string | null;
    dailyDay: string;
    dailyRuns: number;
    dailyLimit: number;
    lastCheckAt: number | null;
    nextDueAt: number | null;
  };
  waitingItems: BotAgendaItem[];
  activeItems: BotAgendaItem[];
  resolvedItems: BotAgendaItem[];
};

/** Bot summary served by `/api/bots` list, detail, and mutation endpoints. */
export type BotSummary = {
  /** Unread autonomous agenda alert badge shown on the Bot list and session toolbar. */
  agendaUnread?: number;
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
  /** Optional I/O or format error reported when syncing workspace Markdown files failed for this Bot. */
  workspaceSyncError?: string | null;
  createdAt: string;
  updatedAt: string;
  scheduledJobCount: number;
  enabledScheduledJobCount: number;
  activeSessionCount: number;
  latestSessionId: string | null;
};

/** Memory retention tier in a Bot's append-only ledger (`L2` episodic vs `L3` semantic). */
export type BotMemoryTier = 'episodic' | 'semantic';

/** Structured category tagging each memory ledger entry. */
export type BotMemoryCategory = 'observation' | 'experience' | 'decision' | 'preference';

/** Origin channel recorded for each Bot memory ledger event. */
export type BotMemorySourceType =
  | 'user_direct'
  | 'mcp_agent'
  | 'auto_consolidator'
  | 'dream'
  | 'workspace_edit'
  | 'agenda_resolution'
  | 'candidate_promotion'
  | 'undo';

/** Trust classification attached to a Bot memory record. */
export type BotMemoryTrustLevel = 'verified' | 'inferred' | 'untrusted_fallback';

/** One inspectable memory record returned by `GET /api/bots/:botId/memory`. */
export type BotMemoryInspectRecord = {
  recordId: string;
  tier: BotMemoryTier;
  category: BotMemoryCategory;
  content: string;
  tags: string[];
  importance: 1 | 2 | 3 | 4 | 5;
  sourceSessionId?: string;
  whenCondition?: string;
  evidenceNote?: string;
  lastOpId?: string;
  sourceType?: BotMemorySourceType;
  principal?: string;
  trustLevel?: BotMemoryTrustLevel;
  supersedesRecordId?: string;
  recordedAtMs: number;
  invalidated: boolean;
  /** Number of times this ledger record was returned by recall. */
  recallCount?: number;
  /** Timestamp (ms) when this ledger record was last returned by recall. */
  lastRecalledAtMs?: number;
};

/** One staged memory candidate awaiting cross-session rehearsal, dreaming review, or user promotion. */
export type BotMemoryCandidateRecord = {
  id: string;
  content: string;
  category: BotMemoryCategory;
  importance: 1 | 2 | 3 | 4 | 5;
  tags: string[];
  sourceType: BotMemorySourceType;
  sourceSessionId?: string;
  sessionIds: string[];
  evidenceNote?: string;
  seenCount: number;
  firstSeenAtMs: number;
  lastSeenAtMs: number;
  expiresAtMs: number;
};

/** Result payload returned by `POST /api/bots/:botId/memory/ops/:opId/undo`. */
export type UndoBotMemoryOpResult = {
  undoOpId: string;
  targetOpId: string;
  action: 'invalidated_upsert' | 'reverted_supersede' | 'restored_invalidated';
  restoredRecordId?: string;
  invalidatedRecordId?: string;
  deduplicated: boolean;
};

/** Paginated memory response returned by `GET /api/bots/:botId/memory`. */
export type BotMemoryListResponse = {
  records: BotMemoryInspectRecord[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
};

/** Result returned by `POST /api/bots/:botId/sessions`. */
export type OpenBotSessionResponse = {
  sessionId: string;
  provider: BotCoordinatorProvider;
  projectPath: string;
  sessionName: string;
  botId: string;
  permissionMode?: string;
  reused: boolean;
};

/** Request body for `POST /api/bots`. */
export type CreateBotPayload = {
  projectPath: string;
  slug?: string;
  name: string;
  avatar?: string | null;
  defaultProvider?: BotCoordinatorProvider;
  defaultModel?: string | null;
  defaultEffort?: string | null;
  permissionMode?: string;
  allowUnattendedElevation?: boolean;
  soulPrompt?: string;
  workingState?: Partial<BotWorkingState>;
};

/** Request body for `PUT /api/bots/:botId`. */
export type UpdateBotPayload = {
  legacyProposalSessionId?: string;
  proposalId?: string;
  slug?: string;
  name?: string;
  avatar?: string | null;
  defaultProvider?: BotCoordinatorProvider;
  defaultModel?: string | null;
  defaultEffort?: string | null;
  permissionMode?: string;
  allowUnattendedElevation?: boolean;
  soulPrompt?: string;
  workingState?: Partial<BotWorkingState>;
};

/** Request body for `PATCH /api/bots/:botId/working-state`. */
export type BotPatchWorkingStatePayload = Partial<BotWorkingState>;

/** Origin of the active Bot memory embedding configuration (`ui`, `disabled`, `env`, or `none`). */
export type BotEmbeddingSettingsSource = 'ui' | 'disabled' | 'env' | 'none';

/** Redacted view of Bot memory embedding settings returned by `/api/bots/settings/embedding`. */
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

/** Mode selecting whether background Bot tasks follow each Bot or use a fixed global engine. */
export type BotConsolidationEngineMode = 'bot_default' | 'custom';

/** Distinct background LLM task kinds configurable under global Bot background settings. */
export type BotBackgroundTaskKind = 'consolidation' | 'dream' | 'agenda_check' | 'title_generation';

/** Mode selecting whether one global background task inherits the default, follows each Bot, or uses a custom engine. */
export type BotBackgroundTaskOverrideMode = 'follow_default' | 'bot_default' | 'custom';

/** Global per-task background engine override returned by `/api/bots/settings/consolidation`. */
export type BotBackgroundTaskOverride = {
  mode: BotBackgroundTaskOverrideMode;
  provider: BotCoordinatorProvider | null;
  model: string | null;
  effort: string | null;
};

/** Map of global per-task overrides for all Bot background LLM task kinds. */
export type BotBackgroundTaskOverrides = Record<BotBackgroundTaskKind, BotBackgroundTaskOverride>;

/** Resolved effective engine/model/effort for a Bot background task, plus which tier produced it. */
export type BotResolvedBackgroundEngine = {
  provider: BotCoordinatorProvider;
  model: string | null;
  effort: string | null;
  source: 'bot_custom' | 'global_override' | 'global_default' | 'bot_default';
};

/** Global Bot background engine settings returned by `/api/bots/settings/consolidation`. */
export type BotConsolidationSettingsView = {
  mode: BotConsolidationEngineMode;
  provider: BotCoordinatorProvider | null;
  model: string | null;
  effort: string | null;
  overrides: BotBackgroundTaskOverrides;
};

/** Payload accepted by `PUT /api/bots/settings/consolidation`. */
export type UpdateBotConsolidationSettingsPayload = {
  mode: BotConsolidationEngineMode;
  provider?: BotCoordinatorProvider | null;
  model?: string | null;
  effort?: string | null;
  overrides?: Partial<Record<BotBackgroundTaskKind, {
    mode: BotBackgroundTaskOverrideMode;
    provider?: BotCoordinatorProvider | null;
    model?: string | null;
    effort?: string | null;
  }>>;
};

//----------------- BOT MEMORY DREAMING, AUTOMATION & ACTIVITY ------------

/** Per-Bot dreaming model selection mode. */
export type BotDreamModelMode = 'follow_consolidation' | 'bot_default' | 'custom';

/** Per-Bot autonomous workbench check model selection mode. */
export type BotAgendaModelMode = 'follow_global' | 'bot_default' | 'custom';

/** Lightweight summary of a scheduled job bound to a Bot. */
export type BotBoundScheduledJobSummary = {
  id: string;
  name: string;
  cronExpression: string;
  timezone: string;
  enabled: boolean;
  lastRunAt: string | null;
  lastStatus: string | null;
};

/** Unified per-Bot automation & dreaming settings returned by `/api/bots/:botId/automation`. */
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

/** Payload accepted by `PUT /api/bots/:botId/automation`. */
export type UpdateBotAutomationSettingsPayload = {
  agendaEnabled?: boolean;
  timezone?: string;
  quietStart?: string;
  quietEnd?: string;
  maxDailyChecks?: number;
  agendaModelMode?: BotAgendaModelMode;
  agendaProvider?: BotCoordinatorProvider | null;
  agendaModel?: string | null;
  agendaEffort?: string | null;
  dreamEnabled?: boolean;
  dreamWindowStart?: string;
  dreamWindowEnd?: string;
  dreamModelMode?: BotDreamModelMode;
  dreamProvider?: BotCoordinatorProvider | null;
  dreamModel?: string | null;
  dreamEffort?: string | null;
};

/** Category of one Bot background activity entry. */
export type BotActivityType =
  | 'dream'
  | 'consolidation'
  | 'agenda_check'
  | 'title_generation'
  | 'archive'
  | 'scheduled_job';

/** Outcome status of one Bot background activity entry. */
export type BotActivityStatus = 'running' | 'completed' | 'skipped' | 'preempted' | 'failed';

/** Token and cost usage reported for one background Bot activity entry. */
export type BotActivityUsage = {
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheReadTokens?: number | null;
  totalTokens?: number | null;
  costUsd?: number | null;
};

/** 7-day rolling usage rollup returned by `GET /api/bots/:botId/activity`. */
export type BotActivitySummary = {
  windowDays: number;
  totalRuns: number;
  totalTokens: number;
  totalCostUsd: number;
  byType: Partial<Record<BotActivityType, { runs: number; totalTokens: number; costUsd: number }>>;
};

/** Single timeline entry returned by `GET /api/bots/:botId/activity`. */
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

/** Secret-masked read-only view of the QMD provider (`/api/bots/settings/external-memory`). */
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

/** Connectivity probe result returned by `POST /api/bots/settings/external-memory/test`. */
export type TestBotExternalMemoryResult = {
  ok: boolean;
  provider: 'qmd' | 'none';
  latencyMs: number;
  hitsCount?: number;
  error?: string;
};

/** Metadata summary of one topic knowledge note under `.bot/knowledge/<slug>.md`. */
export type BotKnowledgeNoteSummary = {
  slug: string;
  relPath: string;
  title: string;
  sizeBytes: number;
  updatedAtMs: number;
};

/** Full topic knowledge note payload returned by `GET /api/bots/:botId/knowledge/:slug`. */
export type BotKnowledgeNoteDetail = BotKnowledgeNoteSummary & {
  content: string;
};

/** Mutation counts recorded by a completed Bot memory dreaming run. */
export type BotDreamLastRunStats = {
  coreUpserted: number;
  coreRetired: number;
  knowledgeUpserted: number;
  knowledgeDeleted: number;
  episodesCleaned: number;
  candidatesPromoted?: number;
  candidatesDismissed?: number;
};

/** Risk reason code explaining why a dreaming plan requires manual confirmation. */
export type BotDreamProposalRiskReason =
  | 'delete_knowledge_notes'
  | 'high_core_churn'
  | 'bulk_episode_cleanup';

/** Pending high-risk dreaming proposal summary shown in `BotMemoryPanel`. */
export type BotDreamProposalSummary = {
  proposalId: string;
  createdAtMs: number;
  trigger: 'auto' | 'manual';
  riskReasons: BotDreamProposalRiskReason[];
  summary: string;
  stats: BotDreamLastRunStats;
  deleteKnowledgeSlugs: string[];
  cleanupEpisodeDateKeys: string[];
  upsertFactsPreview: string[];
  /** Existing core memory entries scheduled for retirement so users can verify before applying. */
  retireFactsPreview?: Array<{ recordId: string; content: string }>;
  /** Candidate entries scheduled for promotion during this dream run. */
  promoteCandidatesPreview?: string[];
};

/** Persisted dreaming metadata surfaced in `BotMemoryPanel`. */
export type BotDreamState = {
  lastDreamAtMs: number | null;
  lastTrigger: 'auto' | 'manual' | null;
  lastInputHash: string | null;
  lastSummary: string | null;
  lastStats: BotDreamLastRunStats | null;
  lastBackupDir: string | null;
  lastStatus: 'completed' | 'skipped' | 'failed' | 'pending_review' | null;
  lastError: string | null;
  pendingProposal?: BotDreamProposalSummary | null;
};

/** Response payload returned by `GET /api/bots/:botId/knowledge`. */
export type BotKnowledgeListResponse = {
  notes: BotKnowledgeNoteSummary[];
  archiveNote: BotKnowledgeNoteSummary | null;
  dreamState: BotDreamState;
  isDreaming: boolean;
};

/** Result returned by `POST /api/bots/:botId/memory/dream`. */
export type BotDreamRunResult = {
  status: 'completed' | 'skipped' | 'preempted' | 'failed' | 'pending_review';
  botId: string;
  trigger: 'auto' | 'manual';
  summary: string;
  stats: BotDreamLastRunStats;
  backupDir: string | null;
  proposal?: BotDreamProposalSummary | null;
  reason?: string;
  ranAtMs: number;
};

// ---------------------------

/** Payload accepted by `PUT /api/bots/settings/embedding`. */
export type UpdateBotEmbeddingSettingsPayload = {
  enabled: boolean;
  endpointUrl: string;
  model: string;
  apiKey?: string;
  clearApiKey?: boolean;
  timeoutMs?: number;
  minVectorCosine?: number;
};

/** Payload accepted by `POST /api/bots/settings/embedding/test`. */
export type TestBotEmbeddingPayload = {
  endpointUrl: string;
  model: string;
  apiKey?: string;
  useStoredApiKey?: boolean;
  timeoutMs?: number;
};

/** Connectivity probe result returned by `POST /api/bots/settings/embedding/test`. */
export type TestBotEmbeddingResult = {
  ok: boolean;
  latencyMs: number;
  model: string;
  dimensions?: number;
  error?: string;
};

/** Payload accepted by `POST /api/bots/settings/embedding/models`. */
export type FetchBotEmbeddingModelsPayload = {
  endpointUrl: string;
  apiKey?: string;
  useStoredApiKey?: boolean;
  timeoutMs?: number;
};

/** Result returned by `POST /api/bots/settings/embedding/models`. */
export type FetchBotEmbeddingModelsResult = {
  models: string[];
  modelsUrl: string;
};

// ---------------------------

//----------------- IM CHANNELS ----------------
/** Supported IM platform identifier for Bot IM channel connections. */
export type ImPlatform = 'slack' | 'weixin';

/** Live connection status of a configured Bot IM channel. */
export type ImConnectionStatus = 'unconfigured' | 'disconnected' | 'connecting' | 'connected' | 'error' | 'disabled';

/** Remote permission ceiling allowed for IM-triggered Bot turns. */
export type ImRemotePermissionMode = 'default' | 'acceptEdits';

/** Model selection mode for an individual IM channel connection. */
export type ImConnectionModelMode = 'bot_default' | 'custom';

/** Safe public summary of a Bot IM connection returned by `/api/im-channels`. */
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
  groupMode: 'disabled' | 'allowlist_mention';
  allowedChannelIds: string[];
  remotePermissionMode: ImRemotePermissionMode;
  modelMode?: ImConnectionModelMode;
  customProvider?: BotCoordinatorProvider | null;
  customModel?: string | null;
  customEffort?: string | null;
  approvalTimeoutMs: number;
  maxQueueDepth: number;
  inboxTtlMs: number;
  configVersion: number;
  createdAt: string;
  updatedAt: string;
};

/** Authorized external IM user identity binding for a connection. */
export type ImIdentityBindingRecord = {
  bindingId: string;
  connectionId: string;
  workspaceId: string;
  externalUserId: string;
  principalUserId: number;
  scope: 'dm_only' | 'dm_and_allowlisted_channels';
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
};

/** Active or invalidated IM conversation mapped to a CloudCLI Bot session. */
export type ImConversationRecord = {
  conversationId: string;
  connectionId: string;
  workspaceId: string;
  channelId: string;
  conversationKind: 'dm' | 'channel_thread' | 'group_room';
  canonicalThreadKey: string;
  botId: string;
  sessionId: string;
  /** Provider of the currently bound active CloudCLI session, when still present and unarchived. */
  sessionProvider?: LLMProvider | null;
  status: 'active' | 'invalidated' | 'needs_reconciliation';
  createdAt: string;
  updatedAt: string;
};

/** Result of testing a Slack IM connection (`auth.test`). */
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

/** Admin-reviewable `im_inbox` item requiring manual reconciliation after a mid-run restart. */
export type ImInboxIssueRecord = {
  inboxId: string;
  connectionId: string;
  channelId: string;
  externalUserId: string;
  sessionId: string | null;
  runId: string | null;
  status: string;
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
  status: string;
  attemptCount: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
};

/** Request payload for creating a Bot Slack IM connection. */
export type CreateImConnectionPayload = {
  platform: ImPlatform;
  displayName: string;
  workspaceId: string;
  botToken: string;
  appToken: string;
  signingSecret?: string;
  enabled?: boolean;
  remotePermissionMode?: ImRemotePermissionMode;
  approvalTimeoutMs?: number;
  maxQueueDepth?: number;
};

/** Request payload for updating an existing Bot IM connection. */
export type UpdateImConnectionPayload = {
  displayName?: string;
  workspaceId?: string;
  botToken?: string;
  appToken?: string;
  signingSecret?: string;
  enabled?: boolean;
  remotePermissionMode?: ImRemotePermissionMode;
  approvalTimeoutMs?: number;
  maxQueueDepth?: number;
};

// ---------------------------

//----------------- VOICE DIAGNOSTICS ------------

/** Privacy-safe voice lifecycle event for the local buffer and exported report. */
export type VoiceDiagnosticEvent = {
  at: string;
  event: string;
  elapsedMs?: number;
  code?: string;
  trigger?: VoiceStartTrigger;
  phase?: 'gum' | 'audio' | 'target' | 'ws';
  errorName?: string;
  errorMessage?: string;
  visibilityState?: string;
  hasFocus?: boolean;
  userActivation?: 'active' | 'been_active' | 'inactive' | 'unsupported';
  permissionState?: string;
  audioInputCount?: number;
  seq?: number;
  preBuffer?: number;
  bufferedAmount?: number;
  contextState?: string;
  sampleRate?: number;
  reusedContext?: boolean;
  processCalls?: number;
  emptyInputCalls?: number;
  nonZeroSamples?: number;
  silentFrames?: number;
  processStarted?: boolean;
  emptyInput?: boolean;
  rebuilt?: boolean;
};

// ---------------------------
//----------------- BOT TELEMETRY & IM OPS METRICS ------------

/** Supported window sizes (in days) for local Bot usage telemetry (`GET /api/bots/metrics`). */
export type BotMetricsWindowDays = 7 | 30 | 90;

/** Local-only Bot feature usage telemetry snapshot (numeric counters, rates, durations only). */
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

/** Active or unresolved `im_inbox` counts returned by `GET /api/im-channels/health`. */
export type ImInboxQueueSnapshot = {
  queued: number;
  awaitingInstruction: number;
  dispatching: number;
  running: number;
  needsReconciliation: number;
};

/** Active or unresolved `im_outbox` counts returned by `GET /api/im-channels/health`. */
export type ImOutboxQueueSnapshot = {
  pending: number;
  sending: number;
  uncertain: number;
  failedPermanent: number;
};

/** Percentile summary over bounded in-memory IM latency samples. */
export type ImLatencySummary = {
  sampleCount: number;
  p50Ms: number | null;
  p95Ms: number | null;
  maxMs: number | null;
};

/** Sliding-window operational metrics for IM channels (1h or 24h). */
export type ImWindowMetrics = {
  windowMinutes: 60 | 1440;
  inboxAccepted: number;
  inboxMerged: number;
  coalesceRate: number | null;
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
  outboxRateLimitRate: number | null;
  outboxRetries: number;
  outboxRetryRate: number | null;
  outboxFailedPermanent: number;
  outboxUncertain: number;
  queueWaitLatency: ImLatencySummary;
  turnDurationLatency: ImLatencySummary;
};

/** Per-connection realtime status and queue snapshot visible to the signed-in user. */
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

/** Per-bot aggregated realtime IM queue depth across visible connections. */
export type ImOpsBotSnapshot = {
  botId: string;
  inbox: ImInboxQueueSnapshot;
  outbox: ImOutboxQueueSnapshot;
};

/** Operational metrics snapshot returned alongside `health` by `GET /api/im-channels/health`. */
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

/** Combined payload shape returned by `GET /api/im-channels/health`. */
export type ImHealthStatusResponse = {
  health: {
    status: string;
    reason?: string;
    autoConnectEnabled: boolean;
  };
  metrics?: ImOpsMetricsSnapshot | null;
};
