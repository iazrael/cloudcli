/** Wire types shared by the BOT service and its UI. Storage-only and UI-only projections stay with their owners. */
import type { BotCoordinatorProvider } from './capabilities.js';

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

/** Global per-task background engine override returned by `/api/bots/settings/consolidation`. */
export type BotBackgroundTaskOverride = {
  mode: BotBackgroundTaskOverrideMode;
  provider: BotCoordinatorProvider | null;
  model: string | null;
  effort: string | null;
};

/** Full map of global per-task overrides for all Bot background LLM task kinds. */
export type BotBackgroundTaskOverrides = Record<BotBackgroundTaskKind, BotBackgroundTaskOverride>;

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

/** Risk reason code explaining why a dreaming plan requires manual confirmation. */
export type BotDreamProposalRiskReason =
  | 'delete_knowledge_notes'
  | 'high_core_churn'
  | 'bulk_episode_cleanup';

/** Supported window sizes (in days) for local Bot usage telemetry (`GET /api/bots/metrics`). */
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

/** Result payload returned by `POST /api/bots/:botId/memory/ops/:opId/undo`. */
export type UndoBotMemoryOpResult = {
  undoOpId: string;
  targetOpId: string;
  action: 'invalidated_upsert' | 'reverted_supersede' | 'restored_invalidated';
  restoredRecordId?: string;
  invalidatedRecordId?: string;
  deduplicated: boolean;
};

/** Connectivity probe result returned by `POST /api/bots/settings/external-memory/test`. */
export type TestBotExternalMemoryResult = {
  ok: boolean;
  provider: 'qmd' | 'none';
  latencyMs: number;
  hitsCount?: number;
  error?: string;
};

/** Connectivity probe result returned by `POST /api/bots/settings/embedding/test`. */
export type TestBotEmbeddingResult = {
  ok: boolean;
  latencyMs: number;
  model: string;
  dimensions?: number;
  error?: string;
};

/** Result returned by `POST /api/bots/settings/embedding/models`. */
export type FetchBotEmbeddingModelsResult = {
  models: string[];
  modelsUrl: string;
};
