import { assertProviderNotRetired } from '@/shared/index.js';
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { botsDb, getConnection, projectsDb, scheduledJobsDb, sessionsDb } from '@/modules/database/index.js';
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
  BotWorkingState,
  PatchBotWorkingStateInput,
} from '@/shared/types.js';
import { AppError, getErrorCode, normalizeProjectPath, readBotProfileProposal } from '@/shared/utils.js';

import { BOT_COORDINATOR_PROVIDERS } from '../../../shared/protocol/capabilities.js';

import { reconcileAgendaWithWorkingState } from './bot-agenda.service.js';
import {
  getMemoryCandidateById,
  listMemoryCandidates,
  observeMemoryCandidate,
  removeMemoryCandidates,
} from './bot-memory-candidates.store.js';
import { evaluateLongTermMemoryAdmission } from './bot-memory-gate.js';
import type { BotMemoryManager } from './bot-memory-manager.service.js';
import {
  botMemoryManager,
  findSemanticMemoryDuplicateReason,
  stripLeadingMemoryDiaryDate,
} from './bot-memory-manager.service.js';
import { recordBotMetric } from './bot-telemetry.service.js';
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

const COORDINATOR_PROVIDERS: ReadonlySet<BotCoordinatorProvider> = new Set(BOT_COORDINATOR_PROVIDERS);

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
  assertProviderNotRetired(provider);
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
 * Ensures an active Bot's workspace files (`.bot/AGENTS.md`, `.bot/MEMORY.md`, `.bot/STATE.md`) exist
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
  const dbPatch: { soulPrompt?: string } = {};

  const diskPersona = botWorkspaceStore.readPersona(base.projectPath, BOT_SOUL_PROMPT_MAX_CHARS);
  if (diskPersona !== null && diskPersona !== base.soulPrompt) {
    soulPrompt = diskPersona;
    dbPatch.soulPrompt = diskPersona;
  }

  if (dbPatch.soulPrompt !== undefined) {
    const updated = botsDb.update(base.botId, dbPatch);
    if (updated) {
      return mapBotRow(updated);
    }
  }

  return {
    ...base,
    soulPrompt,
  };
}

// Resolve the existing prefix even for a workspace that has not been created yet.
// Keep this comparison key separate from the project's path used by foreign keys.
function workspaceIdentity(directory: string): string {
  try {
    return fs.realpathSync.native(directory);
  } catch (error) {
    const parent = path.dirname(directory);
    if (getErrorCode(error) !== 'ENOENT' || parent === directory) throw error;
    return path.join(workspaceIdentity(parent), path.basename(directory));
  }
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
    const projectPath = normalizeProjectPath(path.resolve(rawProjectPath));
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

    const identity = workspaceIdentity(projectPath);
    const existingInWorkspace = botsDb.listBoundWorkspacePaths().some((bound) => {
      if (bound === projectPath) return true;
      try {
        return workspaceIdentity(bound) === identity;
      } catch (error) {
        // An unavailable mount or broken link must not block unrelated workspaces.
        // The exact stored path remains reserved even when it cannot be resolved.
        const code = getErrorCode(error);
        if (!code || !['ENOTDIR', 'ELOOP', 'EACCES', 'EPERM', 'ESTALE', 'EIO'].includes(code)) throw error;
        console.warn('[Bots] Cannot resolve existing workspace alias:', { bound, code });
        return false;
      }
    });
    if (existingInWorkspace) {
      throw new AppError(
        `Workspace "${projectPath}" is already bound to another Bot. Each workspace can only have one Bot.`,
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
      if (
        hydrated.workingState.activeGoals.length > 0
        || hydrated.workingState.blockers.length > 0
      ) {
        reconcileAgendaWithWorkingState(hydrated.botId, hydrated.workingState, hydrated.workingState);
      }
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

    assertProviderNotRetired(bot.defaultProvider);
    if (options.reuseLatest !== false) {
      const existing = sessionsDb.getSessionsByBotId(bot.botId, { includeArchived: false })[0];
      if (existing) {
        assertProviderNotRetired(existing.provider);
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
      tiers: options.tiers ?? ['semantic'],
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
      sourceType: 'user_direct',
      trustLevel: 'verified',
    });
    if (!invalidated.deduplicated) {
      recordBotMetric('memory.user_invalidate', { botId });
    }
    broadcastBotsChanged(botId, 'memory_invalidated');
    return invalidated;
  },

  /**
   * Reverts a previously committed memory ledger operation (`POST /api/bots/:botId/memory/ops/:opId/undo`).
   */
  async undoBotMemoryOp(
    botId: string,
    targetOpId: string,
    options: { undoOpId?: string; principal?: string } = {},
    memoryManager: BotMemoryManager = botMemoryManager,
  ) {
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
    const result = await memoryManager.undoOp({
      botId,
      targetOpId,
      undoOpId: options.undoOpId,
      principal: options.principal,
    });
    broadcastBotsChanged(botId, 'memory_undo');
    return result;
  },

  /**
   * Lists pending (non-expired) memory candidates staged in `<workspace>/.bot/memory-candidates.json`
   * (`GET /api/bots/:botId/memory/candidates`).
   */
  listBotMemoryCandidates(botId: string) {
    const existing = botsDb.getById(botId);
    if (!existing) {
      throw new AppError(`Bot not found: ${botId}`, {
        code: 'BOT_NOT_FOUND',
        statusCode: 404,
      });
    }
    return {
      candidates: listMemoryCandidates(existing.project_path),
    };
  },

  /**
   * Manually promotes a staged memory candidate into long-term `.bot/MEMORY.md` & `.bot/ledger.jsonl`
   * (`POST /api/bots/:botId/memory/candidates/:candidateId/promote`).
   */
  async promoteBotMemoryCandidate(
    botId: string,
    candidateId: string,
    options: { principal?: string } = {},
    memoryManager: BotMemoryManager = botMemoryManager,
  ) {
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
    const candidate = getMemoryCandidateById(existing.project_path, candidateId);
    if (!candidate) {
      throw new AppError(`Memory candidate not found: ${candidateId}`, {
        code: 'MEMORY_CANDIDATE_NOT_FOUND',
        statusCode: 404,
      });
    }
    const personaText = botsService.getMemoryPersona(botsService.getBotById(botId)!);
    try {
      const retained = await memoryManager.retain({
        botId,
        opId: `candidate-promote:${candidate.id}`,
        tier: 'semantic',
        category: candidate.category,
        content: candidate.content,
        importance: Math.min(5, Math.max(4, candidate.importance)),
        tags: Array.from(new Set([...candidate.tags, 'candidate-promoted'])),
        sourceSessionId: candidate.sourceSessionId,
        sourceType: 'user_direct',
        principal: options.principal ?? 'user:promote',
        trustLevel: 'verified',
        evidenceNote: candidate.evidenceNote ?? '用户确认晋升自待观察候选',
        rejectNearDuplicates: true,
        personaText,
      });
      removeMemoryCandidates(existing.project_path, [candidate.id]);
      broadcastBotsChanged(botId, 'memory_candidate_promoted');
      return {
        candidateId: candidate.id,
        record: retained.record,
        deduplicated: retained.deduplicated,
      };
    } catch (error) {
      if (
        error instanceof AppError
        && (error.code === 'BOT_MEMORY_DUPLICATE_FACT' || error.code === 'BOT_MEMORY_DUPLICATES_PERSONA')
      ) {
        removeMemoryCandidates(existing.project_path, [candidate.id]);
        broadcastBotsChanged(botId, 'memory_candidate_dismissed');
        return {
          candidateId: candidate.id,
          record: null,
          deduplicated: true,
        };
      }
      throw error;
    }
  },

  /**
   * Handles MCP `bot_memory_retain` writes through the admission gate, duplicate check,
   * candidate staging pool, and cross-session auto-promotion while keeping `/mcp/bots` thin.
   * Consumed by `bots-mcp.routes.ts`.
   */
  async retainBotMemoryFromMcp(
    input: {
      botId: string;
      sessionId: string;
      opId?: string;
      category: BotMemoryCategory;
      content: string;
      importance?: number;
      tags?: string[];
      evidenceNote?: string;
      supersedesRecordId?: string;
    },
    memoryManager: BotMemoryManager = botMemoryManager,
  ) {
    const bot = botsService.getBotById(input.botId);
    if (!bot || bot.status !== 'active') {
      throw new AppError('当前 Bot 不存在或已停用。', {
        code: 'BOT_INACTIVE',
        statusCode: 403,
      });
    }
    const cleanedContent = stripLeadingMemoryDiaryDate(input.content);
    if (!cleanedContent) {
      throw new AppError('Memory content must not be empty.', {
        code: 'INVALID_BOT_MEMORY_INPUT',
        statusCode: 400,
      });
    }

    const importance = input.importance ?? 4;
    const personaText = botsService.getMemoryPersona(bot);

    // Verify `supersedesRecordId` refers to an actual active semantic record so a hallucinated ID
    // cannot bypass the candidate staging pool.
    let verifiedSupersedesId = input.supersedesRecordId?.trim() || undefined;
    let activeRecordsCache: Array<{ recordId: string; content: string }> | null = null;
    const loadActiveRecords = async () => {
      if (activeRecordsCache) return activeRecordsCache;
      const activeList = await memoryManager.listRecords(input.botId, {
        includeInvalidated: false,
        tiers: ['semantic'],
        limit: 200,
      });
      activeRecordsCache = activeList.records;
      return activeRecordsCache;
    };
    if (verifiedSupersedesId) {
      const active = await loadActiveRecords();
      if (!active.some((rec) => rec.recordId === verifiedSupersedesId)) {
        verifiedSupersedesId = undefined;
      }
    }

    const admission = evaluateLongTermMemoryAdmission({
      content: cleanedContent,
      category: input.category,
      importance,
      sourceType: 'mcp_agent',
      trustLevel: 'inferred',
      supersedesRecordId: verifiedSupersedesId,
    });

    if (admission.action === 'reject') {
      throw new AppError(admission.reason, {
        code: 'BOT_MEMORY_REJECTED_BY_GATE',
        statusCode: 400,
        details: { reasonCode: admission.reasonCode },
      });
    }

    if (admission.action === 'stage') {
      const activeRecords = await loadActiveRecords();
      const dup = findSemanticMemoryDuplicateReason(cleanedContent, {
        personaText,
        activeRecords,
      });
      if (dup) {
        throw new AppError(
          dup.kind === 'persona'
            ? '该记忆已存在于人设或工作规范中，无需重复写入。'
            : `已存在相近长期记忆（id=${dup.existing.recordId}），如需更新请传 supersedesRecordId。`,
          {
            code: dup.kind === 'persona' ? 'BOT_MEMORY_DUPLICATES_PERSONA' : 'BOT_MEMORY_DUPLICATE_FACT',
            statusCode: 409,
            ...(dup.kind === 'fact' ? { details: { existingRecordId: dup.existing.recordId } } : {}),
          },
        );
      }

      const observed = observeMemoryCandidate(bot.projectPath, {
        content: cleanedContent,
        category: input.category,
        importance,
        tags: input.tags,
        sourceType: 'mcp_agent',
        sourceSessionId: input.sessionId,
        evidenceNote: input.evidenceNote,
      });
      if (observed.shouldAutoPromote) {
        try {
          const retained = await memoryManager.retain({
            botId: input.botId,
            opId: input.opId,
            tier: 'semantic',
            category: observed.candidate.category,
            content: observed.candidate.content,
            importance: Math.max(4, observed.candidate.importance),
            tags: Array.from(new Set([...observed.candidate.tags, 'rehearsed-promoted'])),
            sourceSessionId: input.sessionId,
            sourceType: 'candidate_promotion',
            principal: `session:${input.sessionId}`,
            trustLevel: 'inferred',
            evidenceNote: observed.candidate.evidenceNote ?? '跨会话多次复现自动晋升',
            rejectNearDuplicates: true,
            personaText,
          });
          removeMemoryCandidates(bot.projectPath, [observed.candidate.id]);
          if (!retained.deduplicated) {
            recordBotMetric('memory.mcp.retain', { botId: input.botId });
          }
          broadcastBotsChanged(input.botId, 'mcp_memory_retain');
          return { ...retained, promotedFromCandidate: true };
        } catch (error) {
          if (
            error instanceof AppError
            && (error.code === 'BOT_MEMORY_DUPLICATE_FACT' || error.code === 'BOT_MEMORY_DUPLICATES_PERSONA')
          ) {
            // Concurrent promotion or duplicate content: drop the stuck candidate cleanly.
            removeMemoryCandidates(bot.projectPath, [observed.candidate.id]);
            broadcastBotsChanged(input.botId, 'memory_candidate_dismissed');
          }
          throw error;
        }
      }
      broadcastBotsChanged(input.botId, 'mcp_memory_candidate_staged');
      return {
        staged: true,
        deduplicated: observed.merged,
        candidate: observed.candidate,
        message: admission.reason,
      };
    }

    const retained = await memoryManager.retain({
      botId: input.botId,
      opId: input.opId,
      tier: 'semantic',
      category: input.category,
      content: cleanedContent,
      importance,
      tags: input.tags,
      sourceSessionId: input.sessionId,
      sourceType: 'mcp_agent',
      principal: `session:${input.sessionId}`,
      trustLevel: 'inferred',
      evidenceNote: input.evidenceNote,
      supersedesRecordId: verifiedSupersedesId,
      rejectNearDuplicates: true,
      personaText,
    });
    if (!retained.deduplicated) {
      recordBotMetric('memory.mcp.retain', { botId: input.botId });
    }
    broadcastBotsChanged(input.botId, 'mcp_memory_retain');
    return retained;
  },

  /**
   * Dismisses a staged memory candidate from `<workspace>/.bot/memory-candidates.json`
   * (`POST /api/bots/:botId/memory/candidates/:candidateId/dismiss`).
   */
  dismissBotMemoryCandidate(botId: string, candidateId: string) {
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
    const removed = removeMemoryCandidates(existing.project_path, [candidateId]);
    if (removed === 0) {
      throw new AppError(`Memory candidate not found: ${candidateId}`, {
        code: 'MEMORY_CANDIDATE_NOT_FOUND',
        statusCode: 404,
      });
    }
    broadcastBotsChanged(botId, 'memory_candidate_dismissed');
    return { dismissed: true, candidateId: candidateId.trim() };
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

  // A legacy card has an ID but no receipt. Only an explicit apply may register it.
  async registerLegacyProposal(botId: string, sessionId: string, proposalId: string, soulPrompt: string) {
    const mismatch = new AppError('Profile proposal does not match this session.', {
      code: 'BOT_PROFILE_PROPOSAL_MISMATCH', statusCode: 409,
    });
    if (sessionsDb.getSessionById(sessionId)?.bot_id !== botId) throw mismatch;
    const history = await sessionsService.fetchHistory(sessionId);
    const found = history.messages.some(message => {
      const proposal = readBotProfileProposal(message);
      return proposal?.legacyProposalSessionId === sessionId && proposal.botId === botId
        && proposal.proposalId === proposalId && proposal.soulPrompt === soulPrompt
        && proposal.status === 'proposed';
    });
    if (!found || sessionsDb.getSessionById(sessionId)?.bot_id !== botId) throw mismatch;
    if (!botsDb.getProfileProposal(botId, proposalId)) {
      botsDb.createProfileProposal(botId, sessionId, validateSoulPrompt(soulPrompt), proposalId);
    }
  },

  getProfileProposalStatus(botId: string, proposalId?: string) {
    const row = botsDb.getProfileProposal(botId, proposalId);
    return {
      proposalId: row?.proposalId ?? proposalId ?? null,
      status: !row ? 'unknown' : row.appliedAt ? 'applied' : 'pending',
      appliedAt: row?.appliedAt ?? null,
    };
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

    if (patch.proposalId) {
      const proposal = botsDb.getProfileProposal(botId, patch.proposalId);
      if (!proposal || !nextSoulPrompt || proposal.personaHash !== createHash('sha256').update(nextSoulPrompt).digest('hex')) {
        throw new AppError('Profile proposal does not match this Bot or persona.', {
          code: 'BOT_PROFILE_PROPOSAL_MISMATCH', statusCode: 409,
        });
      }
      if (proposal.appliedAt) return mapBotRow(existing);
    }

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

    let wrotePersona = false;
    let mapped: BotRecord;
    try {
      try {
        if (nextSoulPrompt !== undefined) {
          wrotePersona = botWorkspaceStore.writePersona(existing.project_path, targetName, nextSoulPrompt);
          if (patch.proposalId && !wrotePersona) throw new Error('Persona file unavailable.');
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        throw new AppError(`Failed to persist Bot workspace files: ${message}`, {
          code: 'BOT_WORKSPACE_WRITE_FAILED',
          statusCode: 500,
        });
      }

      const dbPatch = {
        ...(nextSlug !== undefined ? { slug: nextSlug } : {}),
        ...(nextName !== undefined ? { name: nextName } : {}),
        ...(patch.avatar !== undefined ? { avatar: patch.avatar } : {}),
        ...(patch.defaultProvider !== undefined ? { defaultProvider: nextProvider } : {}),
        ...(patch.defaultModel !== undefined ? { defaultModel: patch.defaultModel?.trim() || null } : {}),
        ...(patch.defaultEffort !== undefined ? { defaultEffort: patch.defaultEffort?.trim() || null } : {}),
        ...(nextPermissionMode !== undefined ? { permissionMode: nextPermissionMode } : {}),
        ...(nextSoulPrompt !== undefined ? { soulPrompt: nextSoulPrompt } : {}),
        ...(nextWorkingStateJson !== undefined ? { workingStateJson: nextWorkingStateJson } : {}),
      };
      const save = () => {
        const updated = botsDb.update(botId, dbPatch);
        if (!updated) {
          throw new AppError(`Bot not found: ${botId}`, {
            code: 'BOT_NOT_FOUND',
            statusCode: 404,
          });
        }
        const record = mapBotRow(updated);
        if (nextWorkingStateObj !== undefined) {
          reconcileAgendaWithWorkingState(record.botId, record.workingState, currentWorking);
        }
        return record;
      };
      mapped = patch.proposalId ? botsDb.applyProfileProposal(botId, patch.proposalId, save) : save();
    } catch (error) {
      // Best-effort rollback of .bot/AGENTS.md if the subsequent DB update failed (e.g. slug conflict).
      try {
        if (wrotePersona) {
          botWorkspaceStore.writePersona(existing.project_path, existing.name, existing.soul_prompt);
        }
      } catch (rollbackError) {
        console.warn('[BotsService] Failed to roll back workspace files after update error:', {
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
    if (nextWorkingStateObj !== undefined) {
      try {
        botWorkspaceStore.writeWorkingState(mapped.projectPath, mapped.name, mapped.workingState);
      } catch (exportError) {
        console.warn('[BotsService] Failed to export .bot/STATE.md after updateBot:', {
          botId: mapped.botId,
          error: exportError instanceof Error ? exportError.message : String(exportError),
        });
      }
    }
    broadcastBotsChanged(mapped.botId, 'updated');
    return mapped;
  },

  /** MCP memory writes compare against all workspace instructions, including unmanaged text. */
  getMemoryPersona(bot: BotRecord): string {
    return botWorkspaceStore.readFullAgentsText(bot.projectPath) ?? bot.soulPrompt;
  },

  /** Validate suggested workbench changes before registering a proposal for the MCP session. */
  createProfileProposal(bot: BotRecord, sessionId: string, soulPrompt: string, goals: string[], note: string): string {
    if (goals.length || note) {
      serializeValidatedWorkingState({
        ...bot.workingState,
        ...(goals.length ? { activeGoals: goals } : {}),
        ...(note ? { nextWakeupNote: note } : {}),
      });
    }
    return botsDb.createProfileProposal(bot.botId, sessionId, soulPrompt);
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

    const current = parseWorkingStateJson(existing.working_state_json);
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
    const sanitizedNextState = parseWorkingStateJson(serialized);

    // DB-first: atomically update working_state_json and bot_agenda_items in SQLite,
    // then export `.bot/STATE.md` as a best-effort one-way read-only snapshot.
    const db = getConnection();
    const updated = db.transaction(() => {
      const row = options.expectedWorkingState !== undefined
        ? botsDb.compareAndSwapWorkingStateJson(botId, existing.working_state_json, serialized)
        : botsDb.updateWorkingStateJson(botId, serialized);
      if (!row) {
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
      reconcileAgendaWithWorkingState(row.bot_id, sanitizedNextState, current);
      return row;
    })();
    const mapped = mapBotRow(updated);
    try {
      botWorkspaceStore.writeWorkingState(mapped.projectPath, mapped.name, mapped.workingState);
    } catch (exportError) {
      console.warn('[BotsService] Failed to export .bot/STATE.md after patchWorkingState:', {
        botId: mapped.botId,
        error: exportError instanceof Error ? exportError.message : String(exportError),
      });
    }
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
   *   removes bound scheduled jobs, and deletes the `bots` row (freeing `project_path`);
   * - Preserves `.bot/` (including `.bot/AGENTS.md`, `.bot/MEMORY.md`, `.bot/ledger.jsonl`) by default;
   *   optionally removes the entire `.bot/` directory when requested, while never touching repository root files.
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
    workspaceMetaCleanupError: string | null;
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

    // Serialize deletion & optional `.bot/` cleanup on the workspace memory queue so any
    // in-flight read completes first and any queued write sees the fence and aborts cleanly.
    const { deleted, workspaceMetaCleaned, workspaceMetaCleanupError } = await memoryManager.runWorkspaceExclusive(
      existing.project_path,
      () => {
        memoryManager.close(botId, existing.project_path);

        const deletedRow = botsDb.deleteArchivedBot(botId);
        if (deletedRow.status === 'not_found') {
          throw new AppError(`Bot not found: ${botId}`, {
            code: 'BOT_NOT_FOUND',
            statusCode: 404,
          });
        }
        if (deletedRow.status === 'not_archived') {
          throw new AppError(`Bot "${deletedRow.bot.name}" must be archived before it can be permanently deleted.`, {
            code: 'BOT_NOT_ARCHIVED',
            statusCode: 409,
          });
        }

        let cleaned = false;
        let cleanupError: string | null = null;
        if (options.cleanWorkspaceMeta) {
          try {
            cleaned = botWorkspaceStore.removeWorkspaceMetaDir(deletedRow.bot.project_path);
          } catch (error) {
            cleanupError = error instanceof Error ? error.message : String(error);
            console.warn('[BotsService] Failed to remove workspace .bot/ directory during Bot deletion:', {
              botId,
              projectPath: deletedRow.bot.project_path,
              error: cleanupError,
            });
          }
        }

        return {
          deleted: deletedRow,
          workspaceMetaCleaned: cleaned,
          workspaceMetaCleanupError: cleanupError,
        };
      },
    );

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

    return {
      botId,
      projectPath: deleted.bot.project_path,
      unboundSessionCount: deleted.unboundSessionIds.length,
      deletedJobCount: deleted.deletedJobCount,
      workspaceMetaCleaned,
      workspaceMetaCleanupError,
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
   * Builds the `ProjectDeleteLifecycleHook` registered at the server composition root:
   * - Soft archive (`force = false`): keeps Bot rows and workspace memory files intact, disables
   *   all bound scheduled jobs, and invokes deactivation hooks for in-flight turns/tokens.
   * - Force delete (`force = true`): invokes deactivation hooks, closes workspace `.bot/index.db`
   *   handles, and deletes bound scheduled jobs atomically in the project deletion transaction
   *   (cascading `bots` rows while leaving user workspace files untouched).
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
        // Close workspace index handle before DB delete so file descriptors are released cleanly.
        for (const bot of preDeleteBots) {
          memoryManager.close(bot.bot_id, projectPath);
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
            for (const botId of committedBotIds) {
              memoryManager.close(botId, projectPath);
            }
          },
        };
      },
    };
  },
};
