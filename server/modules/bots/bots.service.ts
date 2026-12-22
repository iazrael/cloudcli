import { randomBytes } from 'node:crypto';

import { botsDb, projectsDb, scheduledJobsDb, sessionsDb } from '@/modules/database/index.js';
import { isProjectForceDeleting } from '@/modules/projects/index.js';
import type { ProjectDeleteLifecycleHook } from '@/modules/projects/index.js';
import { providerCapabilitiesService, sessionsService } from '@/modules/providers/index.js';
import { broadcastBotsChanged, broadcastScheduledJobsChanged, broadcastSessionUpserted } from '@/modules/websocket/index.js';
import type {
  BotCoordinatorProvider,
  BotMemoryCategory,
  BotMemoryInspectRecord,
  BotMemoryTier,
  BotRecord,
  BotRow,
  BotStatus,
  BotStorageCleanupRow,
  BotWorkingState,
  PatchBotWorkingStateInput,
} from '@/shared/types.js';
import { AppError, normalizeProjectPath } from '@/shared/utils.js';

import type { BotMemoryManager } from './bot-memory-manager.service.js';
import { botMemoryManager } from './bot-memory-manager.service.js';
import { botWorkspaceStore } from './bot-workspace.store.js';

/**
 * Strict UTF-8 serialized JSON size ceiling for a Bot's L1 `working_state_json`.
 * Consumed by `bots.service.ts` and future MCP/REST validation & tests.
 */
export const BOT_WORKING_STATE_MAX_BYTES = 2048;

/**
 * Maximum character length for a Bot's L0 `soul_prompt`.
 * Consumed by `bots.service.ts` and tests.
 */
export const BOT_SOUL_PROMPT_MAX_CHARS = 8192;

const COORDINATOR_PROVIDERS: ReadonlySet<BotCoordinatorProvider> = new Set([
  'zcode',
  'claude',
  'codex',
  'antigravity',
]);

const SLUG_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const EMPTY_WORKING_STATE: BotWorkingState = {
  activeGoals: [],
  blockers: [],
  nextWakeupNote: '',
};

/**
 * Optional runtime hook called whenever one or more Bots transition out of `active`
 * (archive, project archive, or project force-delete) so runtime components can
 * immediately revoke MCP tokens and request run aborts.
 */
export type BotDeactivationHook = (
  botId: string,
  reason: 'archived' | 'deleted' | 'project_archived' | 'project_force_deleted',
) => void | Promise<void>;

let botDeactivationHook: BotDeactivationHook | null = null;
let botActivationHook: ((bot: BotRecord) => void) | null = null;

/**
 * Registers (or clears with `null`) the runtime deactivation callback invoked
 * when a Bot is archived or affected by project archive/force-delete.
 * Consumed by runtime wiring (`server/index.ts`) and tests.
 */
export function setBotDeactivationHook(hook: BotDeactivationHook | null): void {
  botDeactivationHook = hook;
}

/**
 * Registers (or clears with `null`) the internal activation callback invoked
 * immediately after a Bot is created or resumed so workspace file watchers
 * attach before the Bot's first conversation turn.
 * Consumed by `bots-runtime.service.ts`.
 */
export function setBotActivationHook(hook: ((bot: BotRecord) => void) | null): void {
  botActivationHook = hook;
}

/**
 * Input payload for `botsService.createBot`.
 */
export type CreateBotInput = {
  projectPath: string;
  slug?: string;
  name: string;
  avatar?: string | null;
  defaultProvider?: BotCoordinatorProvider;
  defaultModel?: string | null;
  defaultEffort?: string | null;
  permissionMode?: string;
  /**
   * Explicit user opt-in required when granting `bypassPermissions`, because
   * unattended elevation also lifts the Worker ceiling in `execution-settings.service.ts`.
   */
  allowUnattendedElevation?: boolean;
  soulPrompt?: string;
  workingState?: Partial<BotWorkingState>;
};

/**
 * Input payload for `botsService.updateBot`.
 */
export type UpdateBotInput = {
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

/**
 * Enriched Bot view served by `/api/bots` list and detail endpoints, pairing
 * L0/L1 state with live scheduled-job and session counts.
 */
export type BotListSummary = BotRecord & {
  scheduledJobCount: number;
  enabledScheduledJobCount: number;
  activeSessionCount: number;
  latestSessionId: string | null;
};

/**
 * Result returned by `botsService.openOrCreateBotSession` (`POST /api/bots/:botId/sessions`).
 */
export type OpenBotSessionResult = {
  sessionId: string;
  provider: BotCoordinatorProvider;
  projectPath: string;
  sessionName: string;
  botId: string;
  permissionMode: string;
  reused: boolean;
};

function sanitizeStringArray(value: unknown, fieldName: string): string[] {
  if (!Array.isArray(value)) {
    throw new AppError(`${fieldName} must be an array of strings.`, {
      code: 'INVALID_BOT_WORKING_STATE',
      statusCode: 400,
    });
  }
  const result: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') {
      throw new AppError(`${fieldName} entries must be strings.`, {
        code: 'INVALID_BOT_WORKING_STATE',
        statusCode: 400,
      });
    }
    const trimmed = item.trim();
    if (trimmed) {
      result.push(trimmed);
    }
  }
  return result;
}

function serializeValidatedWorkingState(state: BotWorkingState): string {
  const sanitized: BotWorkingState = {
    activeGoals: sanitizeStringArray(state.activeGoals, 'activeGoals'),
    blockers: sanitizeStringArray(state.blockers, 'blockers'),
    nextWakeupNote: typeof state.nextWakeupNote === 'string'
      ? state.nextWakeupNote.trim()
      : (() => {
        throw new AppError('nextWakeupNote must be a string.', {
          code: 'INVALID_BOT_WORKING_STATE',
          statusCode: 400,
        });
      })(),
  };

  const serialized = JSON.stringify(sanitized);
  const byteLength = Buffer.byteLength(serialized, 'utf8');
  if (byteLength > BOT_WORKING_STATE_MAX_BYTES) {
    throw new AppError(
      `Bot working_state_json exceeds ${BOT_WORKING_STATE_MAX_BYTES} bytes (${byteLength} bytes).`,
      {
        code: 'BOT_WORKING_STATE_TOO_LARGE',
        statusCode: 400,
      },
    );
  }
  return serialized;
}

function parseWorkingStateJson(raw: string): BotWorkingState {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ...EMPTY_WORKING_STATE };
    }
    const record = parsed as Record<string, unknown>;
    return {
      activeGoals: Array.isArray(record.activeGoals)
        ? record.activeGoals.filter((item): item is string => typeof item === 'string')
        : [],
      blockers: Array.isArray(record.blockers)
        ? record.blockers.filter((item): item is string => typeof item === 'string')
        : [],
      nextWakeupNote: typeof record.nextWakeupNote === 'string' ? record.nextWakeupNote : '',
    };
  } catch {
    return { ...EMPTY_WORKING_STATE };
  }
}

function validateCoordinatorProvider(provider: string | undefined): BotCoordinatorProvider {
  const candidate = (provider ?? 'zcode') as BotCoordinatorProvider;
  if (!COORDINATOR_PROVIDERS.has(candidate)) {
    throw new AppError(`Unsupported Bot coordinator provider: ${String(provider)}`, {
      code: 'UNSUPPORTED_BOT_PROVIDER',
      statusCode: 400,
    });
  }
  return candidate;
}

function validatePermissionMode(
  provider: BotCoordinatorProvider,
  permissionMode: string | undefined,
  options: { allowUnattendedElevation?: boolean; existingMode?: string } = {},
): string {
  const resolved = permissionMode?.trim() || 'acceptEdits';
  const capabilities = providerCapabilitiesService.getProviderCapabilities(provider);
  if (!capabilities.permissionModes.includes(resolved)) {
    throw new AppError(
      `Permission mode "${resolved}" is not supported by provider "${provider}".`,
      {
        code: 'INVALID_BOT_PERMISSION_MODE',
        statusCode: 400,
      },
    );
  }

  // Switching to or creating with bypassPermissions requires explicit per-Bot authorization.
  if (
    resolved === 'bypassPermissions'
    && options.existingMode !== 'bypassPermissions'
    && options.allowUnattendedElevation !== true
  ) {
    throw new AppError(
      'Granting bypassPermissions to a Bot requires explicit per-Bot confirmation (allowUnattendedElevation: true).',
      {
        code: 'BOT_ELEVATED_PERMISSION_CONFIRMATION_REQUIRED',
        statusCode: 400,
      },
    );
  }

  return resolved;
}

function isPendingPersonaProposalBlocker(blocker: string): boolean {
  const normalized = blocker.trim().toLowerCase();
  if (!normalized) {
    return false;
  }
  const mentionsPersonaDraft =
    normalized.includes('soulprompt')
    || normalized.includes('soul_prompt')
    || normalized.includes('bot_profile_propose')
    || ((normalized.includes('人设') || normalized.includes('角色') || normalized.includes('persona'))
      && (normalized.includes('草案') || normalized.includes('提案') || normalized.includes('draft') || normalized.includes('proposal')));
  const mentionsPendingConfirm =
    normalized.includes('确认')
    || normalized.includes('审阅')
    || normalized.includes('套用')
    || normalized.includes('应用')
    || normalized.includes('confirm')
    || normalized.includes('apply')
    || normalized.includes('approval');
  return mentionsPersonaDraft && mentionsPendingConfirm;
}

function validateSoulPrompt(soulPrompt: string | undefined): string {
  const value = soulPrompt ?? '';
  if (value.length > BOT_SOUL_PROMPT_MAX_CHARS) {
    throw new AppError(`soulPrompt exceeds ${BOT_SOUL_PROMPT_MAX_CHARS} characters.`, {
      code: 'BOT_SOUL_PROMPT_TOO_LONG',
      statusCode: 400,
    });
  }
  return value;
}

function sanitizeSlugCandidate(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

function normalizeBotSlug(rawSlug: string | undefined, fallbackName: string): string {
  const explicit = rawSlug?.trim();
  if (explicit) {
    const candidate = sanitizeSlugCandidate(explicit);
    if (!candidate || !SLUG_PATTERN.test(candidate)) {
      throw new AppError('Bot slug must contain lowercase ASCII letters, digits, hyphens, or underscores.', {
        code: 'INVALID_BOT_SLUG',
        statusCode: 400,
      });
    }
    return candidate;
  }

  const derived = sanitizeSlugCandidate(fallbackName);
  if (derived && SLUG_PATTERN.test(derived)) {
    return derived;
  }

  // Non-ASCII display names (e.g. pure Chinese names like "阿菲") fall back to a
  // stable ASCII identifier when no explicit slug was supplied.
  return `bot-${randomBytes(4).toString('hex')}`;
}

function mapBotRow(row: BotRow): BotRecord {
  return {
    botId: row.bot_id,
    projectPath: row.project_path,
    slug: row.slug,
    name: row.name,
    avatar: row.avatar,
    status: row.status,
    defaultProvider: row.default_provider,
    defaultModel: row.default_model,
    defaultEffort: row.default_effort,
    permissionMode: row.permission_mode,
    soulPrompt: row.soul_prompt,
    workingState: parseWorkingStateJson(row.working_state_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function isUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('UNIQUE constraint failed');
}

function isProjectUniqueConstraintError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('UNIQUE constraint failed: bots.project_path');
}

/**
 * Ensures an active Bot's workspace files (`AGENTS.md`, `MEMORY.md`, `.bot/STATE.md`) exist
 * and mirrors any direct user/agent edits on disk back into the SQLite cache row.
 * Archived Bots remain strictly read-only.
 *
 * By default, filesystem errors are isolated per Bot (logged + surfaced as `workspaceSyncError`)
 * so one corrupted or unwritable workspace never crashes `listBotsByProjectWithSummary` or other Bots.
 * Pass `throwOnWorkspaceError: true` during `createBot` so failed initialization rolls back the DB row.
 */
function hydrateBotFromWorkspace(
  row: BotRow,
  options: { throwOnWorkspaceError?: boolean } = {},
): BotRecord {
  const base = mapBotRow(row);
  if (base.status !== 'active') {
    return base;
  }

  let initialized = false;
  try {
    initialized = botWorkspaceStore.initializeWorkspace({
      projectPath: base.projectPath,
      botName: base.name,
      soulPrompt: base.soulPrompt,
      workingState: base.workingState,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn('[BotsService] Workspace initialization/sync failed for Bot:', {
      botId: base.botId,
      projectPath: base.projectPath,
      error: message,
    });
    if (options.throwOnWorkspaceError) {
      throw new AppError(`Failed to initialize Bot workspace "${base.projectPath}": ${message}`, {
        code: 'BOT_WORKSPACE_INIT_FAILED',
        statusCode: 500,
      });
    }
    return {
      ...base,
      workspaceSyncError: message,
    };
  }

  if (!initialized) {
    return base;
  }

  let soulPrompt = base.soulPrompt;
  let workingState = base.workingState;
  let workspaceSyncError: string | null = null;
  const dbPatch: { soulPrompt?: string; workingStateJson?: string } = {};

  const diskPersona = botWorkspaceStore.readPersona(base.projectPath, BOT_SOUL_PROMPT_MAX_CHARS);
  if (diskPersona !== null && diskPersona !== base.soulPrompt) {
    soulPrompt = diskPersona;
    dbPatch.soulPrompt = diskPersona;
  }

  const diskState = botWorkspaceStore.readWorkingState(base.projectPath);
  if (diskState !== null) {
    try {
      const serialized = serializeValidatedWorkingState(diskState);
      if (serialized !== row.working_state_json) {
        workingState = parseWorkingStateJson(serialized);
        dbPatch.workingStateJson = serialized;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn('[BotsService] Invalid .bot/STATE.md ignored; keeping last valid DB snapshot:', {
        botId: base.botId,
        projectPath: base.projectPath,
        error: message,
      });
      workspaceSyncError = message;
    }
  }

  if (dbPatch.soulPrompt !== undefined || dbPatch.workingStateJson !== undefined) {
    const updated = botsDb.update(base.botId, dbPatch);
    if (updated) {
      return {
        ...mapBotRow(updated),
        ...(workspaceSyncError ? { workspaceSyncError } : {}),
      };
    }
  }

  return {
    ...base,
    soulPrompt,
    workingState,
    ...(workspaceSyncError ? { workspaceSyncError } : {}),
  };
}

/**
 * Application service managing project-scoped Bots, L1 working state validation,
 * transactional pause/archive cascades, and project lifecycle hooks.
 *
 * Consumed by `server/modules/bots/index.ts`, future REST/MCP routes, and tests.
 */
export const botsService = {
  createBot(input: CreateBotInput): BotRecord {
    const rawProjectPath = typeof input.projectPath === 'string' ? input.projectPath.trim() : '';
    if (!rawProjectPath) {
      throw new AppError('projectPath is required.', {
        code: 'INVALID_PROJECT_PATH',
        statusCode: 400,
      });
    }
    const projectPath = normalizeProjectPath(rawProjectPath);
    if (isProjectForceDeleting(projectPath)) {
      throw new AppError('Cannot create a Bot while its project is being permanently deleted.', {
        code: 'PROJECT_FORCE_DELETING',
        statusCode: 409,
      });
    }
    const name = input.name.trim();
    if (!name) {
      throw new AppError('Bot name is required.', {
        code: 'INVALID_BOT_NAME',
        statusCode: 400,
      });
    }

    const existingInWorkspace = botsDb.getByProjectPath(projectPath, { includeArchived: true });
    if (existingInWorkspace) {
      throw new AppError(
        `Workspace "${projectPath}" is already bound to Bot "${existingInWorkspace.name}". Each workspace can only have one Bot.`,
        {
          code: 'BOT_PROJECT_CONFLICT',
          statusCode: 409,
        },
      );
    }

    const slug = normalizeBotSlug(input.slug, name);
    const defaultProvider = validateCoordinatorProvider(input.defaultProvider);
    const permissionMode = validatePermissionMode(defaultProvider, input.permissionMode, {
      allowUnattendedElevation: input.allowUnattendedElevation,
    });
    const soulPrompt = validateSoulPrompt(input.soulPrompt);
    const workingStateJson = serializeValidatedWorkingState({
      activeGoals: input.workingState?.activeGoals ?? [],
      blockers: input.workingState?.blockers ?? [],
      nextWakeupNote: input.workingState?.nextWakeupNote ?? '',
    });

    let createdBotId: string | null = null;
    try {
      const created = botsDb.create({
        projectPath,
        slug,
        name,
        avatar: input.avatar ?? null,
        status: 'active',
        defaultProvider,
        defaultModel: input.defaultModel?.trim() || null,
        defaultEffort: input.defaultEffort?.trim() || null,
        permissionMode,
        soulPrompt,
        workingStateJson,
      });
      createdBotId = created.bot_id;
      const hydrated = hydrateBotFromWorkspace(created, { throwOnWorkspaceError: true });
      botActivationHook?.(hydrated);
      broadcastBotsChanged(hydrated.botId, 'created');
      return hydrated;
    } catch (error) {
      // Roll back the inserted DB row when workspace file initialization fails so the user
      // can fix the directory issue and retry without hitting BOT_PROJECT_CONFLICT.
      if (createdBotId) {
        try {
          botsDb.deleteById(createdBotId);
        } catch (rollbackError) {
          console.error('[BotsService] Failed to roll back Bot row after workspace init failure:', {
            botId: createdBotId,
            error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
          });
        }
      }
      if (isProjectUniqueConstraintError(error)) {
        throw new AppError(
          `Workspace "${projectPath}" is already bound to another Bot. Each workspace can only have one Bot.`,
          {
            code: 'BOT_PROJECT_CONFLICT',
            statusCode: 409,
          },
        );
      }
      if (isUniqueConstraintError(error)) {
        throw new AppError(`Bot slug "${slug}" already exists in this project.`, {
          code: 'BOT_SLUG_CONFLICT',
          statusCode: 409,
        });
      }
      throw error;
    }
  },

  getBotById(botId: string): BotRecord | null {
    const row = botsDb.getById(botId);
    return row ? hydrateBotFromWorkspace(row) : null;
  },

  listBotsByProject(
    projectPath: string,
    options: { includeArchived?: boolean } = {},
  ): BotRecord[] {
    return botsDb.listByProjectPath(projectPath, options).map((row) => hydrateBotFromWorkspace(row));
  },

  /**
   * Lists Bots enriched with bound scheduled-job and active-session summaries
   * for `GET /api/bots`. When `projectPath` is omitted, lists Bots across all
   * active (non-archived) projects for the sidebar Bots list.
   */
  listBotsByProjectWithSummary(
    projectPath?: string,
    options: { includeArchived?: boolean } = {},
  ): BotListSummary[] {
    const trimmedPath = typeof projectPath === 'string' ? projectPath.trim() : '';
    const rows = trimmedPath
      ? botsDb.listByProjectPath(trimmedPath, options)
      : botsDb.listAll(options);
    return rows.map((row) => {
      const record = hydrateBotFromWorkspace(row);
      const jobs = scheduledJobsDb.listByBotId(record.botId);
      const sessions = sessionsDb.getSessionsByBotId(record.botId, { includeArchived: false });
      return {
        ...record,
        scheduledJobCount: jobs.length,
        enabledScheduledJobCount: jobs.filter((job) => job.enabled === 1).length,
        activeSessionCount: sessions.length,
        latestSessionId: sessions[0]?.session_id ?? null,
      };
    });
  },

  /**
   * Loads one Bot with live scheduled-job and session counts, throwing 404 when absent.
   */
  getBotSummaryById(botId: string): BotListSummary {
    const row = botsDb.getById(botId);
    if (!row) {
      throw new AppError(`Bot not found: ${botId}`, {
        code: 'BOT_NOT_FOUND',
        statusCode: 404,
      });
    }
    const record = hydrateBotFromWorkspace(row);
    const jobs = scheduledJobsDb.listByBotId(record.botId);
    const sessions = sessionsDb.getSessionsByBotId(record.botId, { includeArchived: false });
    return {
      ...record,
      scheduledJobCount: jobs.length,
      enabledScheduledJobCount: jobs.filter((job) => job.enabled === 1).length,
      activeSessionCount: sessions.length,
      latestSessionId: sessions[0]?.session_id ?? null,
    };
  },

  /**
   * Opens the latest active unarchived session for a Bot (when `reuseLatest !== false`)
   * or creates and atomically binds a fresh session configured with the Bot's default
   * coordinator provider, model, effort, and permission ceiling.
   */
  async openOrCreateBotSession(
    botId: string,
    options: { reuseLatest?: boolean; initialMessage?: string } = {},
  ): Promise<OpenBotSessionResult> {
    const row = botsDb.getById(botId);
    if (!row) {
      throw new AppError(`Bot not found: ${botId}`, {
        code: 'BOT_NOT_FOUND',
        statusCode: 404,
      });
    }
    const bot = mapBotRow(row);
    if (bot.status !== 'active') {
      throw new AppError(`Bot "${bot.name}" is ${bot.status} and cannot open new sessions.`, {
        code: 'BOT_INACTIVE',
        statusCode: 409,
      });
    }
    const project = projectsDb.getProjectPath(bot.projectPath);
    if (!project || project.isArchived) {
      throw new AppError(`Project for Bot "${bot.name}" is archived or missing.`, {
        code: 'BOT_PROJECT_INACTIVE',
        statusCode: 409,
      });
    }
    if (isProjectForceDeleting(bot.projectPath)) {
      throw new AppError(`Project for Bot "${bot.name}" is being permanently deleted.`, {
        code: 'PROJECT_FORCE_DELETING',
        statusCode: 409,
      });
    }

    if (options.reuseLatest !== false) {
      const existing = sessionsDb.getSessionsByBotId(bot.botId, { includeArchived: false })[0];
      if (existing) {
        return {
          sessionId: existing.session_id,
          provider: existing.provider as BotCoordinatorProvider,
          projectPath: existing.project_path ?? bot.projectPath,
          sessionName: existing.custom_name?.trim() || '',
          botId: bot.botId,
          permissionMode: existing.permission_mode?.trim() || bot.permissionMode,
          reused: true,
        };
      }
    }

    // Leave empty sessions untitled instead of stamping bot.name onto every conversation;
    // the first real user turn populates the session title cleanly.
    const initialMessage = options.initialMessage?.trim() ?? '';
    let createdSessionId: string | null = null;
    try {
      const created = sessionsService.createAppSession(
        bot.defaultProvider,
        bot.projectPath,
        initialMessage,
      );
      createdSessionId = created.sessionId;
      sessionsDb.setSessionBotId(createdSessionId, bot.botId);
      if (bot.defaultModel) {
        sessionsDb.setSessionModel(createdSessionId, bot.defaultModel);
      }
      if (bot.defaultEffort) {
        sessionsDb.setSessionEffort(createdSessionId, bot.defaultEffort);
      }
      sessionsDb.setSessionPermissionMode(createdSessionId, bot.permissionMode);

      const verified = sessionsDb.getSessionById(createdSessionId);
      if (!verified || verified.bot_id !== bot.botId) {
        throw new AppError(`Failed to bind session "${createdSessionId}" to Bot "${bot.botId}".`, {
          code: 'BOT_SESSION_INIT_FAILED',
          statusCode: 500,
        });
      }

      await broadcastSessionUpserted(createdSessionId).catch((error: unknown) => {
        console.warn('[Bots] Failed to broadcast new Bot session upsert:', error);
      });

      return {
        sessionId: createdSessionId,
        provider: bot.defaultProvider,
        projectPath: bot.projectPath,
        sessionName: created.sessionName,
        botId: bot.botId,
        permissionMode: bot.permissionMode,
        reused: false,
      };
    } catch (error) {
      if (createdSessionId) {
        try {
          sessionsDb.deleteSessionById(createdSessionId);
        } catch (cleanupError) {
          console.warn('[Bots] Failed to clean up residual Bot session after creation failure:', cleanupError);
        }
      }
      throw error;
    }
  },

  /**
   * Lists or searches one Bot's persisted memory ledger records for the UI drawer (`GET /api/bots/:botId/memory`).
   * Rejects unknown `botId` before touching disk storage so bogus ids never create orphan directories.
   */
  async listBotMemory(
    botId: string,
    options: {
      query?: string;
      includeInvalidated?: boolean;
      tiers?: BotMemoryTier[];
      categories?: BotMemoryCategory[];
      limit?: number;
      offset?: number;
    } = {},
    memoryManager: BotMemoryManager = botMemoryManager,
  ): Promise<{
    records: BotMemoryInspectRecord[];
    total: number;
    limit: number;
    offset: number;
    hasMore: boolean;
  }> {
    if (!botsDb.getById(botId)) {
      throw new AppError(`Bot not found: ${botId}`, {
        code: 'BOT_NOT_FOUND',
        statusCode: 404,
      });
    }
    const limit = Math.max(1, Math.min(200, Math.floor(options.limit ?? 50)));
    const offset = Math.max(0, Math.floor(options.offset ?? 0));
    const result = await memoryManager.listRecords(botId, {
      query: options.query,
      includeInvalidated: options.includeInvalidated,
      tiers: options.tiers,
      categories: options.categories,
      limit,
      offset,
    });
    return {
      records: result.records,
      total: result.total,
      limit,
      offset,
      hasMore: offset + result.records.length < result.total,
    };
  },

  /**
   * Marks one memory record invalidated via an idempotent single-event ledger append
   * (`POST /api/bots/:botId/memory/:recordId/invalidate`).
   */
  async invalidateBotMemory(
    botId: string,
    targetRecordId: string,
    options: { opId?: string } = {},
    memoryManager: BotMemoryManager = botMemoryManager,
  ): Promise<{ opId: string; targetRecordId: string; deduplicated: boolean }> {
    const existing = botsDb.getById(botId);
    if (!existing) {
      throw new AppError(`Bot not found: ${botId}`, {
        code: 'BOT_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (existing.status !== 'active') {
      throw new AppError(`Bot "${existing.name}" is ${existing.status} and memory records are read-only.`, {
        code: 'BOT_INACTIVE',
        statusCode: 409,
      });
    }
    const trimmedRecordId = targetRecordId.trim();
    if (!trimmedRecordId) {
      throw new AppError('recordId is required.', {
        code: 'INVALID_BOT_MEMORY_INPUT',
        statusCode: 400,
      });
    }
    const invalidated = await memoryManager.invalidate({
      botId,
      targetRecordId: trimmedRecordId,
      opId: options.opId,
    });
    broadcastBotsChanged(botId, 'memory_invalidated');
    return invalidated;
  },

  /**
   * Atomically rebuilds one Bot's derived FTS5 ledger index and workspace Markdown hybrid index
   * (`POST /api/bots/:botId/memory/rebuild`).
   */
  async rebuildBotMemoryIndex(
    botId: string,
    memoryManager: BotMemoryManager = botMemoryManager,
  ): Promise<{ indexedCount: number; appliedOffset: number; workspaceChunkCount?: number }> {
    if (!botsDb.getById(botId)) {
      throw new AppError(`Bot not found: ${botId}`, {
        code: 'BOT_NOT_FOUND',
        statusCode: 404,
      });
    }
    return memoryManager.rebuildFromLedger(botId);
  },

  updateBot(botId: string, patch: UpdateBotInput): BotRecord {
    const existing = botsDb.getById(botId);
    if (!existing) {
      throw new AppError(`Bot not found: ${botId}`, {
        code: 'BOT_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (existing.status !== 'active') {
      throw new AppError(`Bot "${existing.name}" is ${existing.status} and configuration is read-only.`, {
        code: 'BOT_INACTIVE',
        statusCode: 409,
      });
    }

    const nextProvider = patch.defaultProvider !== undefined
      ? validateCoordinatorProvider(patch.defaultProvider)
      : existing.default_provider;
    const nextPermissionMode = (patch.permissionMode !== undefined || patch.defaultProvider !== undefined)
      ? validatePermissionMode(
        nextProvider,
        patch.permissionMode ?? existing.permission_mode,
        {
          allowUnattendedElevation: patch.allowUnattendedElevation,
          existingMode: existing.permission_mode,
        },
      )
      : undefined;

    const nextName = patch.name !== undefined ? patch.name.trim() : undefined;
    if (nextName !== undefined && !nextName) {
      throw new AppError('Bot name cannot be empty.', {
        code: 'INVALID_BOT_NAME',
        statusCode: 400,
      });
    }

    const nextSlug = patch.slug !== undefined
      ? normalizeBotSlug(patch.slug, nextName ?? existing.name)
      : undefined;
    const nextSoulPrompt = patch.soulPrompt !== undefined
      ? validateSoulPrompt(patch.soulPrompt)
      : undefined;

    let nextWorkingStateJson: string | undefined;
    const currentWorking = parseWorkingStateJson(existing.working_state_json);
    const shouldPruneProposalBlockers =
      nextSoulPrompt !== undefined
      && nextSoulPrompt.trim().length > 0
      && patch.workingState?.blockers === undefined;
    const prunedBlockers = shouldPruneProposalBlockers
      ? currentWorking.blockers.filter((item) => !isPendingPersonaProposalBlocker(item))
      : currentWorking.blockers;
    const blockersPruned = prunedBlockers.length !== currentWorking.blockers.length;
    if (patch.workingState !== undefined || blockersPruned) {
      nextWorkingStateJson = serializeValidatedWorkingState({
        activeGoals: patch.workingState?.activeGoals ?? currentWorking.activeGoals,
        blockers: patch.workingState?.blockers ?? prunedBlockers,
        nextWakeupNote: patch.workingState?.nextWakeupNote ?? currentWorking.nextWakeupNote,
      });
    }

    const targetName = nextName ?? existing.name;
    const nextWorkingStateObj = nextWorkingStateJson !== undefined
      ? parseWorkingStateJson(nextWorkingStateJson)
      : undefined;

    // Persist workspace Markdown files BEFORE mutating SQLite so a disk write failure
    // never leaves the database diverged from the workspace source of truth.
    try {
      if (nextSoulPrompt !== undefined) {
        botWorkspaceStore.writePersona(existing.project_path, targetName, nextSoulPrompt);
      }
      if (nextWorkingStateObj !== undefined) {
        botWorkspaceStore.writeWorkingState(existing.project_path, targetName, nextWorkingStateObj);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AppError(`Failed to persist Bot workspace files: ${message}`, {
        code: 'BOT_WORKSPACE_WRITE_FAILED',
        statusCode: 500,
      });
    }

    try {
      const updated = botsDb.update(botId, {
        ...(nextSlug !== undefined ? { slug: nextSlug } : {}),
        ...(nextName !== undefined ? { name: nextName } : {}),
        ...(patch.avatar !== undefined ? { avatar: patch.avatar } : {}),
        ...(patch.defaultProvider !== undefined ? { defaultProvider: nextProvider } : {}),
        ...(patch.defaultModel !== undefined ? { defaultModel: patch.defaultModel?.trim() || null } : {}),
        ...(patch.defaultEffort !== undefined ? { defaultEffort: patch.defaultEffort?.trim() || null } : {}),
        ...(nextPermissionMode !== undefined ? { permissionMode: nextPermissionMode } : {}),
        ...(nextSoulPrompt !== undefined ? { soulPrompt: nextSoulPrompt } : {}),
        ...(nextWorkingStateJson !== undefined ? { workingStateJson: nextWorkingStateJson } : {}),
      });
      if (!updated) {
        throw new AppError(`Bot not found: ${botId}`, {
          code: 'BOT_NOT_FOUND',
          statusCode: 404,
        });
      }
      const mapped = mapBotRow(updated);
      broadcastBotsChanged(mapped.botId, 'updated');
      return mapped;
    } catch (error) {
      // Best-effort rollback of workspace files if the subsequent DB update failed (e.g. slug conflict).
      try {
        if (nextSoulPrompt !== undefined) {
          botWorkspaceStore.writePersona(existing.project_path, existing.name, existing.soul_prompt);
        }
        if (nextWorkingStateObj !== undefined) {
          botWorkspaceStore.writeWorkingState(existing.project_path, existing.name, currentWorking);
        }
      } catch (rollbackError) {
        console.warn('[BotsService] Failed to roll back workspace files after DB update error:', {
          botId,
          error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
        });
      }
      if (isUniqueConstraintError(error)) {
        throw new AppError(`Bot slug "${nextSlug ?? ''}" already exists in this project.`, {
          code: 'BOT_SLUG_CONFLICT',
          statusCode: 409,
        });
      }
      throw error;
    }
  },

  /**
   * Validates that merging a proposed L1 working-state patch onto the Bot's current
   * workbench stays within the 2048-byte UTF-8 ceiling without mutating the database.
   * Used by `/mcp/bots` (`bot_profile_propose`) so validation lives solely in the service layer.
   */
  validateProposedWorkingState(botId: string, patch: PatchBotWorkingStateInput): void {
    const existing = botsDb.getById(botId);
    if (!existing) {
      throw new AppError(`Bot not found: ${botId}`, {
        code: 'BOT_NOT_FOUND',
        statusCode: 404,
      });
    }
    const current = parseWorkingStateJson(existing.working_state_json);
    serializeValidatedWorkingState({
      activeGoals: patch.activeGoals !== undefined ? patch.activeGoals : current.activeGoals,
      blockers: patch.blockers !== undefined ? patch.blockers : current.blockers,
      nextWakeupNote: patch.nextWakeupNote !== undefined ? patch.nextWakeupNote : current.nextWakeupNote,
    });
  },

  /**
   * Merges whitelisted L1 working-state fields in place while strictly enforcing
   * the 2048-byte serialized UTF-8 ceiling.
   *
   * When `options.expectedWorkingState` is provided (e.g. from `BotAutoConsolidator`),
   * performs a compare-and-swap check against the latest persisted state so stale
   * background extractions never overwrite concurrent foreground updates (`409 BOT_WORKING_STATE_CONFLICT`).
   */
  patchWorkingState(
    botId: string,
    patch: PatchBotWorkingStateInput,
    options: { expectedWorkingState?: BotWorkingState } = {},
  ): BotRecord {
    const existing = botsDb.getById(botId);
    if (!existing) {
      throw new AppError(`Bot not found: ${botId}`, {
        code: 'BOT_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (existing.status !== 'active') {
      throw new AppError(`Bot "${existing.name}" is ${existing.status} and working state is read-only.`, {
        code: 'BOT_INACTIVE',
        statusCode: 409,
      });
    }

    const currentRecord = hydrateBotFromWorkspace(existing);
    const current = currentRecord.workingState;
    const currentSerialized = serializeValidatedWorkingState(current);
    if (options.expectedWorkingState !== undefined) {
      const expectedSerialized = serializeValidatedWorkingState(options.expectedWorkingState);
      if (currentSerialized !== expectedSerialized) {
        throw new AppError('Bot working state changed concurrently; refusing stale overwrite.', {
          code: 'BOT_WORKING_STATE_CONFLICT',
          statusCode: 409,
        });
      }
    }

    const nextState: BotWorkingState = {
      activeGoals: patch.activeGoals !== undefined ? patch.activeGoals : current.activeGoals,
      blockers: patch.blockers !== undefined ? patch.blockers : current.blockers,
      nextWakeupNote: patch.nextWakeupNote !== undefined ? patch.nextWakeupNote : current.nextWakeupNote,
    };

    const serialized = serializeValidatedWorkingState(nextState);
    const latestRowBeforeWrite = botsDb.getById(botId);
    const expectedDbJson = latestRowBeforeWrite?.working_state_json ?? existing.working_state_json;

    // Write `.bot/STATE.md` first so a disk I/O error never leaves SQLite ahead of disk.
    try {
      botWorkspaceStore.writeWorkingState(currentRecord.projectPath, currentRecord.name, nextState);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new AppError(`Failed to write Bot working state file: ${message}`, {
        code: 'BOT_WORKSPACE_WRITE_FAILED',
        statusCode: 500,
      });
    }

    const updated = options.expectedWorkingState !== undefined
      ? botsDb.compareAndSwapWorkingStateJson(botId, expectedDbJson, serialized)
      : botsDb.updateWorkingStateJson(botId, serialized);
    if (!updated) {
      try {
        botWorkspaceStore.writeWorkingState(currentRecord.projectPath, currentRecord.name, current);
      } catch (rollbackError) {
        console.warn('[BotsService] Failed to restore .bot/STATE.md after CAS conflict:', {
          botId,
          error: rollbackError instanceof Error ? rollbackError.message : String(rollbackError),
        });
      }
      if (options.expectedWorkingState !== undefined) {
        throw new AppError('Bot working state changed concurrently; refusing stale overwrite.', {
          code: 'BOT_WORKING_STATE_CONFLICT',
          statusCode: 409,
        });
      }
      throw new AppError(`Bot not found: ${botId}`, {
        code: 'BOT_NOT_FOUND',
        statusCode: 404,
      });
    }
    const mapped = mapBotRow(updated);
    broadcastBotsChanged(mapped.botId, 'working_state_patched');
    return mapped;
  },

  /**
   * Archives one Bot atomically: disables all enabled scheduled jobs bound to it,
   * notifies the runtime deactivation hook (token revocation / run abort), and
   * preserves all historical sessions, scheduled job rows, and disk ledgers as read-only.
   */
  async deactivateBot(
    botId: string,
    targetStatus: 'archived' = 'archived',
  ): Promise<{ bot: BotRecord; disabledJobCount: number }> {
    const result = botsDb.transitionStatusAndDisableScheduledJobs(botId, targetStatus);
    if (!result) {
      throw new AppError(`Bot not found: ${botId}`, {
        code: 'BOT_NOT_FOUND',
        statusCode: 404,
      });
    }

    if (result.disabledJobCount > 0) {
      broadcastScheduledJobsChanged();
    }

    await botDeactivationHook?.(botId, targetStatus);
    broadcastBotsChanged(botId, targetStatus);

    return {
      bot: mapBotRow(result.bot),
      disabledJobCount: result.disabledJobCount,
    };
  },

  archiveBot(botId: string): Promise<{ bot: BotRecord; disabledJobCount: number }> {
    return this.deactivateBot(botId, 'archived');
  },

  /**
   * Permanently deletes an already-`archived` Bot:
   * - Rejects active Bots with `409 BOT_NOT_ARCHIVED` so deletion stays a safe two-step workflow;
   * - Stops workspace watchers / consolidators / tokens via deactivation hook and releases memory handles;
   * - Atomically unbinds historical sessions (`bot_id = NULL`, keeping chats as regular project sessions),
   *   removes bound scheduled jobs, deletes the `bots` row (freeing `project_path`), and purges
   *   `~/.cloudcli/bots/<botId>` via the durable cleanup queue;
   * - Preserves workspace root `AGENTS.md` and `MEMORY.md`; optionally removes `.bot/` when requested.
   */
  async deleteBot(
    botId: string,
    options: { cleanWorkspaceMeta?: boolean } = {},
    memoryManager: BotMemoryManager = botMemoryManager,
  ): Promise<{
    botId: string;
    projectPath: string;
    unboundSessionCount: number;
    deletedJobCount: number;
    workspaceMetaCleaned: boolean;
    storageCleanupPending: boolean;
  }> {
    const existing = botsDb.getById(botId);
    if (!existing) {
      throw new AppError(`Bot not found: ${botId}`, {
        code: 'BOT_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (existing.status !== 'archived') {
      throw new AppError(`Bot "${existing.name}" must be archived before it can be permanently deleted.`, {
        code: 'BOT_NOT_ARCHIVED',
        statusCode: 409,
      });
    }

    await botDeactivationHook?.(botId, 'deleted');
    memoryManager.close(botId);

    const deleted = botsDb.deleteArchivedBot(botId);
    if (deleted.status === 'not_found') {
      throw new AppError(`Bot not found: ${botId}`, {
        code: 'BOT_NOT_FOUND',
        statusCode: 404,
      });
    }
    if (deleted.status === 'not_archived') {
      throw new AppError(`Bot "${deleted.bot.name}" must be archived before it can be permanently deleted.`, {
        code: 'BOT_NOT_ARCHIVED',
        statusCode: 409,
      });
    }

    if (deleted.deletedJobCount > 0) {
      broadcastScheduledJobsChanged();
    }
    broadcastBotsChanged(botId, 'deleted');
    for (const sessionId of deleted.unboundSessionIds) {
      void broadcastSessionUpserted(sessionId, { metadataOnly: true }).catch((error) => {
        console.warn('[BotsService] Failed to broadcast unbound session after Bot deletion:', {
          botId,
          sessionId,
          error: error instanceof Error ? error.message : String(error),
        });
      });
    }

    const cleanupResult = await this.drainPendingStorageCleanups(memoryManager, {
      botIds: [botId],
    });
    if (cleanupResult.failed.length > 0) {
      console.warn('[BotsService] Bot disk storage cleanup failed after delete and remains queued for retry:', {
        botId,
        failed: cleanupResult.failed,
      });
    }

    let workspaceMetaCleaned = false;
    if (options.cleanWorkspaceMeta) {
      try {
        workspaceMetaCleaned = botWorkspaceStore.removeWorkspaceMetaDir(deleted.bot.project_path);
      } catch (error) {
        console.warn('[BotsService] Failed to remove workspace .bot/ directory during Bot deletion:', {
          botId,
          projectPath: deleted.bot.project_path,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return {
      botId,
      projectPath: deleted.bot.project_path,
      unboundSessionCount: deleted.unboundSessionIds.length,
      deletedJobCount: deleted.deletedJobCount,
      workspaceMetaCleaned,
      storageCleanupPending: cleanupResult.failed.length > 0,
    };
  },

  /**
   * Restores an `archived` Bot back to `active`.
   * Previously disabled scheduled jobs remain disabled until explicitly re-enabled by the user.
   */
  resumeBot(botId: string): BotRecord {
    const existing = botsDb.getById(botId);
    if (!existing) {
      throw new AppError(`Bot not found: ${botId}`, {
        code: 'BOT_NOT_FOUND',
        statusCode: 404,
      });
    }
    const activeInProject = botsDb.getByProjectPath(existing.project_path, { includeArchived: false });
    if (activeInProject && activeInProject.bot_id !== botId) {
      throw new AppError(
        `Workspace "${existing.project_path}" already has active Bot "${activeInProject.name}". Each workspace can only have one active Bot.`,
        {
          code: 'BOT_PROJECT_CONFLICT',
          statusCode: 409,
        },
      );
    }
    const updated = botsDb.update(botId, { status: 'active' as BotStatus });
    if (!updated) {
      throw new AppError(`Bot not found: ${botId}`, {
        code: 'BOT_NOT_FOUND',
        statusCode: 404,
      });
    }
    const hydrated = hydrateBotFromWorkspace(updated);
    botActivationHook?.(hydrated);
    broadcastBotsChanged(hydrated.botId, 'resumed');
    return hydrated;
  },

  /**
   * Lists Bot disk directories still queued for cleanup (e.g. after an earlier force-delete I/O failure).
   */
  listPendingStorageCleanups(): BotStorageCleanupRow[] {
    return botsDb.listPendingStorageCleanups();
  },

  /**
   * Idempotently drains persisted Bot disk cleanup entries one by one.
   *
   * Each entry is removed from `bot_storage_cleanup_queue` only after `purgeBotMemory`
   * succeeds; failures record `last_error` and leave the entry queued for the next retry
   * or startup sweep.
   */
  async drainPendingStorageCleanups(
    memoryManager: BotMemoryManager = botMemoryManager,
    options: { botIds?: string[] } = {},
  ): Promise<{ cleanedBotIds: string[]; failed: Array<{ botId: string; error: string }> }> {
    const allowed = options.botIds ? new Set(options.botIds) : null;
    const pending = botsDb
      .listPendingStorageCleanups()
      .filter((entry) => !allowed || allowed.has(entry.bot_id));

    const cleanedBotIds: string[] = [];
    const failed: Array<{ botId: string; error: string }> = [];

    for (const entry of pending) {
      // Never purge disk memory for a Bot whose identity row still exists in SQLite
      // (e.g. a previous project force-delete failed before the project row was deleted).
      if (botsDb.getById(entry.bot_id)) {
        botsDb.markStorageCleanupCompleted(entry.bot_id);
        continue;
      }
      try {
        await memoryManager.purgeBotMemory(entry.bot_id);
        botsDb.markStorageCleanupCompleted(entry.bot_id);
        cleanedBotIds.push(entry.bot_id);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        botsDb.recordStorageCleanupFailure(entry.bot_id, message);
        failed.push({ botId: entry.bot_id, error: message });
      }
    }

    return { cleanedBotIds, failed };
  },

  /**
   * Builds the `ProjectDeleteLifecycleHook` registered at the server composition root:
   * - Soft archive (`force = false`): keeps Bot rows and disk ledgers, disables all bound
   *   scheduled jobs, and invokes deactivation hooks for in-flight turns/tokens.
   * - Force delete (`force = true`): persists all affected Bot ids into
   *   `bot_storage_cleanup_queue` and deletes bound scheduled jobs BEFORE the project row
   *   is removed, invokes deactivation hooks, and drains the cleanup queue after the DB
   *   cascade commits. Any I/O failure leaves the failed Bot id(s) persisted so
   *   `drainPendingStorageCleanups` can resume cleanly after failure or restart.
   */
  createProjectDeleteLifecycleHook(
    memoryManager: BotMemoryManager = botMemoryManager,
  ): ProjectDeleteLifecycleHook {
    return {
      async onProjectArchived(projectPath: string): Promise<void> {
        const { botIds, disabledJobCount } = botsDb.disableScheduledJobsByProjectPath(projectPath);
        if (disabledJobCount > 0) {
          broadcastScheduledJobsChanged();
        }
        for (const botId of botIds) {
          await botDeactivationHook?.(botId, 'project_archived');
        }
      },

      async onProjectForceDeleting(projectPath: string) {
        const preDeleteBots = botsDb.listByProjectPath(projectPath, { includeArchived: true });
        for (const bot of preDeleteBots) {
          await botDeactivationHook?.(bot.bot_id, 'project_force_deleted');
        }
        // Close index handles before DB delete so file descriptors do not block disk purge.
        for (const bot of preDeleteBots) {
          memoryManager.close(bot.bot_id);
        }

        let committedBotIds: string[] = [];
        let committedDeletedJobCount = 0;

        return {
          inTransaction() {
            const prepared = botsDb.prepareProjectForceDelete(projectPath);
            committedBotIds = prepared.botIds;
            committedDeletedJobCount = prepared.deletedJobCount;
          },
          async afterCommit() {
            if (committedDeletedJobCount > 0) {
              broadcastScheduledJobsChanged();
            }
            if (committedBotIds.length === 0) {
              return;
            }
            for (const botId of committedBotIds) {
              memoryManager.close(botId);
            }
            const result = await botsService.drainPendingStorageCleanups(memoryManager, {
              botIds: committedBotIds,
            });
            if (result.failed.length > 0) {
              const summary = result.failed
                .map((item) => `${item.botId}: ${item.error}`)
                .join('; ');
              throw new AppError(
                `Failed to purge Bot storage directories (queued for retry): ${summary}`,
                {
                  code: 'BOT_STORAGE_CLEANUP_PENDING',
                  statusCode: 500,
                },
              );
            }
          },
        };
      },
    };
  },
};
