/**
 * Thin JWT-protected REST router for project-scoped Bots mounted at `/api/bots`
 * (behind `authenticateToken` + `parseAuthenticatedBody`).
 *
 * Exposes Bot CRUD, L1 working-state patch, archive/resume lifecycle
 * transitions, opening/creating Bot-bound sessions, and inspecting/invalidating/
 * rebuilding per-Bot memory ledgers.
 *
 * Consumers: `server/index.ts`, `server/modules/bots/index.ts`, and `tests/bots.routes.test.ts`.
 */

import { assertProviderNotRetired } from '@/shared/index.js';
import express from 'express';
import type { Request, Response } from 'express';
import { z } from 'zod';

import type {
  BotActivityType,
  BotCoordinatorProvider,
  BotMemoryCategory,
  BotMemoryDreamService,
  BotMemoryTier,
  BotMetricsWindowDays,
} from '@/shared/types.js';
import { AppError, asyncHandler, createApiSuccessResponse } from '@/shared/utils.js';

import { BOT_COORDINATOR_PROVIDERS } from '../../../shared/protocol/capabilities.js';

import { listBotActivities } from './bot-activity.store.js';
import {
  botAgendaSettingsUpdateSchema,
  botAutomationSettingsUpdateSchema,
  getBotAgendaBoard,
  getBotAutomationSettings,
  updateBotAgendaSettings,
  updateBotAutomationSettings,
  withAgendaUnreadCounts,
} from './bot-agenda.service.js';
import {
  getBotConsolidationSettingsView,
  resetBotConsolidationSettings,
  updateBotConsolidationSettings,
} from './bot-consolidation-settings.service.js';
import {
  fetchBotEmbeddingModels,
  getBotEmbeddingSettingsView,
  resetBotEmbeddingSettings,
  testBotEmbeddingConnection,
  updateBotEmbeddingSettings,
} from './bot-embedding-settings.service.js';
import { botMemoryDreamService } from './bot-memory-dream.service.js';
import type { BotMemoryManager } from './bot-memory-manager.service.js';
import {
  botMemoryManager,
  getBotExternalMemoryStatus,
  testBotExternalMemoryConnection,
} from './bot-memory-manager.service.js';
import { getBotMetrics } from './bot-telemetry.service.js';
import { botsService } from './bots.service.js';

const botMetricsQuerySchema = z.object({
  days: z.enum(['7', '30', '90']).optional(),
  botId: z.string().trim().min(1).max(128).optional(),
});

const VALID_TIERS: ReadonlySet<BotMemoryTier> = new Set(['episodic', 'semantic']);
const VALID_CATEGORIES: ReadonlySet<BotMemoryCategory> = new Set([
  'observation',
  'experience',
  'decision',
  'preference',
]);
const VALID_ACTIVITY_TYPES: ReadonlySet<BotActivityType> = new Set([
  'dream',
  'consolidation',
  'agenda_check',
  'title_generation',
  'archive',
  'scheduled_job',
]);

const workingStatePatchSchema = z.object({
  activeGoals: z.array(z.string()).optional(),
  blockers: z.array(z.string()).optional(),
  nextWakeupNote: z.string().optional(),
}).strict();

const createBotBodySchema = z.object({
  projectPath: z.string().min(1),
  slug: z.string().optional(),
  name: z.string().min(1),
  avatar: z.string().max(256).nullable().optional(),
  defaultProvider: z.string().min(1).max(64).optional(),
  defaultModel: z.string().max(200).nullable().optional(),
  defaultEffort: z.string().max(64).nullable().optional(),
  permissionMode: z.string().min(1).max(64).optional(),
  allowUnattendedElevation: z.boolean().optional(),
  soulPrompt: z.string().optional(),
  workingState: workingStatePatchSchema.optional(),
}).strict();

const updateBotBodySchema = z.object({
  proposalId: z.string().uuid().optional(),
  legacyProposalSessionId: z.string().trim().min(1).max(512).optional(),
  slug: z.string().optional(),
  name: z.string().optional(),
  avatar: z.string().max(256).nullable().optional(),
  defaultProvider: z.string().min(1).max(64).optional(),
  defaultModel: z.string().max(200).nullable().optional(),
  defaultEffort: z.string().max(64).nullable().optional(),
  permissionMode: z.string().min(1).max(64).optional(),
  allowUnattendedElevation: z.boolean().optional(),
  soulPrompt: z.string().optional(),
  workingState: workingStatePatchSchema.optional(),
}).strict();

const openSessionBodySchema = z.object({
  reuseLatest: z.boolean().optional(),
  initialMessage: z.string().max(4000).optional(),
}).strict();

const invalidateMemoryBodySchema = z.object({
  opId: z.string().min(1).max(200).optional(),
}).strict();

const undoMemoryOpBodySchema = z.object({
  undoOpId: z.string().min(1).max(200).optional(),
}).strict();

const dreamProposalActionBodySchema = z.object({
  proposalId: z.string().min(1).max(200),
}).strict();

const updateEmbeddingSettingsBodySchema = z.object({
  enabled: z.boolean(),
  endpointUrl: z.string().max(2048),
  model: z.string().max(256),
  apiKey: z.string().max(2048).optional(),
  clearApiKey: z.boolean().optional(),
  timeoutMs: z.number().finite().min(1_000).max(60_000).optional(),
  minVectorCosine: z.number().finite().min(0).max(1).optional(),
}).strict();

const testEmbeddingBodySchema = z.object({
  endpointUrl: z.string().min(1).max(2048),
  model: z.string().min(1).max(256),
  apiKey: z.string().max(2048).optional(),
  useStoredApiKey: z.boolean().optional(),
  timeoutMs: z.number().finite().min(1_000).max(60_000).optional(),
}).strict();

const fetchEmbeddingModelsBodySchema = z.object({
  endpointUrl: z.string().min(1).max(2048),
  apiKey: z.string().max(2048).optional(),
  useStoredApiKey: z.boolean().optional(),
  timeoutMs: z.number().finite().min(1_000).max(60_000).optional(),
}).strict();

const backgroundTaskOverrideBodySchema = z.object({
  mode: z.enum(['follow_default', 'bot_default', 'custom']),
  provider: z.enum(BOT_COORDINATOR_PROVIDERS).nullable().optional(),
  model: z.string().trim().max(200).nullable().optional(),
  effort: z.string().trim().max(64).nullable().optional(),
}).strict();

const updateConsolidationSettingsBodySchema = z.object({
  mode: z.enum(['bot_default', 'custom']),
  provider: z.enum(BOT_COORDINATOR_PROVIDERS).nullable().optional(),
  model: z.string().trim().max(200).nullable().optional(),
  effort: z.string().trim().max(64).nullable().optional(),
  overrides: z.object({
    consolidation: backgroundTaskOverrideBodySchema.optional(),
    dream: backgroundTaskOverrideBodySchema.optional(),
    agenda_check: backgroundTaskOverrideBodySchema.optional(),
    title_generation: backgroundTaskOverrideBodySchema.optional(),
  }).strict().optional(),
}).strict();

function parseBody<T>(schema: z.ZodType<T>, rawBody: unknown): T {
  const result = schema.safeParse(rawBody ?? {});
  if (!result.success) {
    const firstIssue = result.error.issues[0];
    const message = firstIssue
      ? `${firstIssue.path.join('.') || 'body'}: ${firstIssue.message}`
      : 'Invalid request body.';
    throw new AppError(message, {
      code: 'INVALID_BOT_REQUEST',
      statusCode: 400,
      details: result.error.issues,
    });
  }
  return result.data;
}

function readRequiredParam(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) {
    throw new AppError(`${field} is required.`, {
      code: 'INVALID_BOT_REQUEST',
      statusCode: 400,
    });
  }
  return value.trim();
}

function readQueryString(value: unknown): string {
  if (typeof value === 'string') {
    return value;
  }
  if (Array.isArray(value) && typeof value[0] === 'string') {
    return value[0];
  }
  return '';
}

function parseBooleanQuery(value: unknown, field: string): boolean {
  const raw = readQueryString(value).trim().toLowerCase();
  if (!raw || raw === '0' || raw === 'false') {
    return false;
  }
  if (raw === '1' || raw === 'true') {
    return true;
  }
  throw new AppError(`${field} must be a boolean (true/false/1/0).`, {
    code: 'INVALID_QUERY_PARAMETER',
    statusCode: 400,
  });
}

function parseOptionalIntQuery(
  value: unknown,
  field: string,
  bounds: { min: number; max: number },
): number | undefined {
  const raw = readQueryString(value).trim();
  if (!raw) {
    return undefined;
  }
  if (!/^-?\d+$/.test(raw)) {
    throw new AppError(`${field} must be an integer.`, {
      code: 'INVALID_QUERY_PARAMETER',
      statusCode: 400,
    });
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < bounds.min || parsed > bounds.max) {
    throw new AppError(`${field} must be between ${bounds.min} and ${bounds.max}.`, {
      code: 'INVALID_QUERY_PARAMETER',
      statusCode: 400,
    });
  }
  return parsed;
}

function parseEnumListQuery<T extends string>(
  rawSingle: unknown,
  rawPlural: unknown,
  allowed: ReadonlySet<T>,
  field: string,
): T[] | undefined {
  const collect = (input: unknown): string[] => {
    if (typeof input === 'string') {
      return input.split(',').map((entry) => entry.trim()).filter(Boolean);
    }
    if (Array.isArray(input)) {
      return input.flatMap((item) => collect(item));
    }
    return [];
  };

  const rawValues = [...collect(rawSingle), ...collect(rawPlural)];
  if (rawValues.length === 0) {
    return undefined;
  }

  const resolved: T[] = [];
  const seen = new Set<string>();
  for (const candidate of rawValues) {
    if (!allowed.has(candidate as T)) {
      throw new AppError(`Unsupported ${field} filter value: "${candidate}".`, {
        code: 'INVALID_QUERY_PARAMETER',
        statusCode: 400,
      });
    }
    if (!seen.has(candidate)) {
      seen.add(candidate);
      resolved.push(candidate as T);
    }
  }
  return resolved;
}

/**
 * Builds the `/api/bots` REST router. Accepts an optional `memoryManager` override
 * so route tests run against isolated temporary Bot storage directories.
 */
export function createBotsRouter(options: {
  memoryManager?: BotMemoryManager;
  dreamService?: BotMemoryDreamService;
} = {}): express.Router {
  const memoryManager = options.memoryManager ?? botMemoryManager;
  const dreamService = options.dreamService ?? botMemoryDreamService;
  const router = express.Router();
  const ownerId = (req: Request) => Number((req as Request & { user?: { id?: number } }).user?.id);

  router.get('/:botId/agenda', asyncHandler(async (req: Request, res: Response) => {
    const botId = readRequiredParam(req.params.botId, 'botId');
    const markRead = parseBooleanQuery(req.query.markRead, 'markRead');
    const userId = ownerId(req);
    const board = getBotAgendaBoard(botId, {
      userId: Number.isSafeInteger(userId) && userId > 0 ? userId : null,
      markRead,
    });
    res.json(createApiSuccessResponse(board));
  }));

  router.put('/:botId/agenda/settings', asyncHandler(async (req: Request, res: Response) => {
    const userId = ownerId(req);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      throw new AppError('需要登录', { code: 'UNAUTHORIZED', statusCode: 401 });
    }
    const botId = readRequiredParam(req.params.botId, 'botId');
    const body = parseBody(botAgendaSettingsUpdateSchema, req.body);
    const board = updateBotAgendaSettings(botId, userId, body);
    res.json(createApiSuccessResponse(board));
  }));

  router.get('/:botId/automation', asyncHandler(async (req: Request, res: Response) => {
    const botId = readRequiredParam(req.params.botId, 'botId');
    const userId = ownerId(req);
    const settings = getBotAutomationSettings(botId, {
      userId: Number.isSafeInteger(userId) && userId > 0 ? userId : null,
    });
    res.json(createApiSuccessResponse({ settings }));
  }));

  router.put('/:botId/automation', asyncHandler(async (req: Request, res: Response) => {
    const userId = ownerId(req);
    if (!Number.isSafeInteger(userId) || userId <= 0) {
      throw new AppError('需要登录', { code: 'UNAUTHORIZED', statusCode: 401 });
    }
    const botId = readRequiredParam(req.params.botId, 'botId');
    const body = parseBody(botAutomationSettingsUpdateSchema, req.body);
    const settings = updateBotAutomationSettings(botId, userId, body, Date.now(), { validated: true });
    res.json(createApiSuccessResponse({ settings }));
  }));

  router.get('/:botId/activity', asyncHandler(async (req: Request, res: Response) => {
    const botId = readRequiredParam(req.params.botId, 'botId');
    const types = parseEnumListQuery(req.query.type, req.query.types, VALID_ACTIVITY_TYPES, 'type');
    const limit = parseOptionalIntQuery(req.query.limit, 'limit', { min: 1, max: 100 });
    const offset = parseOptionalIntQuery(req.query.offset, 'offset', { min: 0, max: 10_000 });
    const result = listBotActivities(botId, { types, limit, offset });
    res.json(createApiSuccessResponse(result));
  }));

  router.get(
    '/',
    asyncHandler(async (req: Request, res: Response) => {
      const rawProjectPath = readQueryString(req.query.projectPath).trim();
      const includeArchived = parseBooleanQuery(req.query.includeArchived, 'includeArchived');
      const bots = botsService.listBotsByProjectWithSummary(
        rawProjectPath || undefined,
        { includeArchived },
      );
      res.json(createApiSuccessResponse({ bots: withAgendaUnreadCounts(bots) }));
    }),
  );

  router.post(
    '/',
    asyncHandler(async (req: Request, res: Response) => {
      const body = parseBody(createBotBodySchema, req.body);
      const created = botsService.createBot({
        ...body,
        defaultProvider: body.defaultProvider as BotCoordinatorProvider | undefined,
      });
      const bot = botsService.getBotSummaryById(created.botId);
      res.status(201).json(createApiSuccessResponse({ bot }));
    }),
  );

  // Static `/settings/embedding*` routes MUST precede `/:botId`.
  router.get(
    '/settings/embedding',
    asyncHandler(async (_req: Request, res: Response) => {
      const settings = getBotEmbeddingSettingsView();
      res.json(createApiSuccessResponse({ settings }));
    }),
  );

  router.put(
    '/settings/embedding',
    asyncHandler(async (req: Request, res: Response) => {
      const body = parseBody(updateEmbeddingSettingsBodySchema, req.body);
      const settings = updateBotEmbeddingSettings(body);
      res.json(createApiSuccessResponse({ settings }));
    }),
  );

  router.delete(
    '/settings/embedding',
    asyncHandler(async (_req: Request, res: Response) => {
      const settings = resetBotEmbeddingSettings();
      res.json(createApiSuccessResponse({ settings }));
    }),
  );

  router.post(
    '/settings/embedding/test',
    asyncHandler(async (req: Request, res: Response) => {
      const body = parseBody(testEmbeddingBodySchema, req.body);
      const result = await testBotEmbeddingConnection(body);
      res.json(createApiSuccessResponse({ result }));
    }),
  );

  router.post(
    '/settings/embedding/models',
    asyncHandler(async (req: Request, res: Response) => {
      const body = parseBody(fetchEmbeddingModelsBodySchema, req.body);
      const result = await fetchBotEmbeddingModels(body);
      res.json(createApiSuccessResponse(result));
    }),
  );

  // Static `/settings/consolidation` routes MUST precede `/:botId`.
  router.get(
    '/settings/consolidation',
    asyncHandler(async (_req: Request, res: Response) => {
      const settings = getBotConsolidationSettingsView();
      res.json(createApiSuccessResponse({ settings }));
    }),
  );

  router.put(
    '/settings/consolidation',
    asyncHandler(async (req: Request, res: Response) => {
      assertProviderNotRetired(req.body?.provider);
      const body = parseBody(updateConsolidationSettingsBodySchema, req.body);
      const settings = updateBotConsolidationSettings({
        mode: body.mode,
        provider: (body.provider ?? null) as BotCoordinatorProvider | null,
        model: body.model ?? null,
        effort: body.effort ?? null,
        ...(body.overrides ? { overrides: body.overrides } : {}),
      });
      res.json(createApiSuccessResponse({ settings }));
    }),
  );

  router.delete(
    '/settings/consolidation',
    asyncHandler(async (_req: Request, res: Response) => {
      const settings = resetBotConsolidationSettings();
      res.json(createApiSuccessResponse({ settings }));
    }),
  );

  // Static `/settings/external-memory*` routes MUST precede `/:botId`.
  router.get(
    '/settings/external-memory',
    asyncHandler(async (_req: Request, res: Response) => {
      const status = getBotExternalMemoryStatus();
      res.json(createApiSuccessResponse({ status }));
    }),
  );

  router.post(
    '/settings/external-memory/test',
    asyncHandler(async (_req: Request, res: Response) => {
      const result = await testBotExternalMemoryConnection();
      res.json(createApiSuccessResponse({ result }));
    }),
  );

  // Local-only usage telemetry; static route MUST precede `/:botId`.
  router.get(
    '/metrics',
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = botMetricsQuerySchema.safeParse({
        days: typeof req.query.days === 'string' ? req.query.days : undefined,
        botId: typeof req.query.botId === 'string' && req.query.botId.trim()
          ? req.query.botId.trim()
          : undefined,
      });
      if (!parsed.success) {
        throw new AppError('Invalid metrics query parameters. Expected days to be 7, 30, or 90.', {
          code: 'VALIDATION_ERROR',
          statusCode: 400,
        });
      }
      const days = (parsed.data.days ? Number(parsed.data.days) : 30) as BotMetricsWindowDays;
      let embedding = { enabled: false, model: null as string | null };
      try {
        const view = getBotEmbeddingSettingsView();
        embedding = { enabled: Boolean(view.enabled), model: view.model.trim() || null };
      } catch (error) {
        console.warn('[BotsRoutes] Failed to read embedding settings for metrics:', error instanceof Error ? error.message : String(error));
      }
      let externalMemoryConfigured = false;
      try {
        externalMemoryConfigured = Boolean(getBotExternalMemoryStatus().qmd.configured);
      } catch (error) {
        console.warn('[BotsRoutes] Failed to read external memory status for metrics:', error instanceof Error ? error.message : String(error));
      }
      const metrics = getBotMetrics({
        days,
        botId: parsed.data.botId,
        embedding,
        externalMemoryConfigured,
      });
      res.json(createApiSuccessResponse({ metrics }));
    }),
  );

  router.get(
    '/:botId',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const [bot] = withAgendaUnreadCounts([botsService.getBotSummaryById(botId)]);
      res.json(createApiSuccessResponse({ bot }));
    }),
  );

  router.put(
    '/:botId',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const { legacyProposalSessionId, ...body } = parseBody(updateBotBodySchema, req.body);
      if (legacyProposalSessionId) {
        if (!body.proposalId || !body.soulPrompt) {
          throw new AppError('Missing proposal ID or persona.', { code: 'VALIDATION_ERROR', statusCode: 400 });
        }
        await botsService.registerLegacyProposal(botId, legacyProposalSessionId, body.proposalId, body.soulPrompt);
      }
      botsService.updateBot(botId, {
        ...body,
        defaultProvider: body.defaultProvider as BotCoordinatorProvider | undefined,
      });
      const bot = botsService.getBotSummaryById(botId);
      res.json(createApiSuccessResponse({ bot }));
    }),
  );

  router.patch(
    '/:botId/working-state',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const body = parseBody(workingStatePatchSchema, req.body);
      botsService.patchWorkingState(botId, body);
      const bot = botsService.getBotSummaryById(botId);
      res.json(createApiSuccessResponse({ bot }));
    }),
  );

  router.post(
    '/:botId/resume',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      botsService.resumeBot(botId);
      const bot = botsService.getBotSummaryById(botId);
      res.json(createApiSuccessResponse({ bot }));
    }),
  );

  router.post(
    '/:botId/archive',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const { disabledJobCount } = await botsService.archiveBot(botId);
      const bot = botsService.getBotSummaryById(botId);
      res.json(createApiSuccessResponse({ bot, disabledJobCount }));
    }),
  );

  router.delete(
    '/:botId',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const cleanWorkspaceMeta = parseBooleanQuery(req.query.cleanWorkspaceMeta, 'cleanWorkspaceMeta');
      const result = await botsService.deleteBot(botId, { cleanWorkspaceMeta }, memoryManager);
      res.json(createApiSuccessResponse(result));
    }),
  );

  router.post(
    '/:botId/sessions',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const body = parseBody(openSessionBodySchema, req.body);
      const session = await botsService.openOrCreateBotSession(botId, body);
      res.status(session.reused ? 200 : 201).json(createApiSuccessResponse(session));
    }),
  );

  router.get(
    '/:botId/memory',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const query = readQueryString(req.query.query).trim() || undefined;
      const includeInvalidated = parseBooleanQuery(req.query.includeInvalidated, 'includeInvalidated');
      const tiers = parseEnumListQuery(req.query.tier, req.query.tiers, VALID_TIERS, 'tier');
      const categories = parseEnumListQuery(
        req.query.category,
        req.query.categories,
        VALID_CATEGORIES,
        'category',
      );
      const limit = parseOptionalIntQuery(req.query.limit, 'limit', { min: 1, max: 200 });
      const offset = parseOptionalIntQuery(req.query.offset, 'offset', { min: 0, max: 1_000_000 });

      const result = await botsService.listBotMemory(
        botId,
        {
          query,
          includeInvalidated,
          tiers,
          categories,
          limit,
          offset,
        },
        memoryManager,
      );
      res.json(createApiSuccessResponse(result));
    }),
  );

  router.get(
    '/:botId/memory/candidates',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const result = botsService.listBotMemoryCandidates(botId);
      res.json(createApiSuccessResponse(result));
    }),
  );

  router.post(
    '/:botId/memory/candidates/:candidateId/promote',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const candidateId = readRequiredParam(req.params.candidateId, 'candidateId');
      const userId = (req as Request & { user?: { id?: number } }).user?.id;
      const result = await botsService.promoteBotMemoryCandidate(
        botId,
        candidateId,
        { principal: typeof userId === 'number' ? `user:${userId}` : 'user:unknown' },
        memoryManager,
      );
      res.json(createApiSuccessResponse(result));
    }),
  );

  router.post(
    '/:botId/memory/candidates/:candidateId/dismiss',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const candidateId = readRequiredParam(req.params.candidateId, 'candidateId');
      const result = botsService.dismissBotMemoryCandidate(botId, candidateId);
      res.json(createApiSuccessResponse(result));
    }),
  );

  router.post(
    '/:botId/memory/rebuild',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const result = await botsService.rebuildBotMemoryIndex(botId, memoryManager);
      res.json(createApiSuccessResponse(result));
    }),
  );

  router.post(
    '/:botId/memory/dream',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const result = await dreamService.runDream(botId, { trigger: 'manual' });
      res.json(createApiSuccessResponse({ result }));
    }),
  );

  router.post(
    '/:botId/memory/dream/proposal/apply',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const body = parseBody(dreamProposalActionBodySchema, req.body);
      if (!dreamService.applyDreamProposal) {
        throw new AppError('Dream proposal confirmation is unavailable.', {
          code: 'BOT_DREAM_PROPOSAL_UNAVAILABLE',
          statusCode: 501,
        });
      }
      const result = await dreamService.applyDreamProposal(botId, body.proposalId);
      res.json(createApiSuccessResponse({ result }));
    }),
  );

  router.post(
    '/:botId/memory/dream/proposal/dismiss',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const body = parseBody(dreamProposalActionBodySchema, req.body);
      if (!dreamService.dismissDreamProposal) {
        throw new AppError('Dream proposal dismissal is unavailable.', {
          code: 'BOT_DREAM_PROPOSAL_UNAVAILABLE',
          statusCode: 501,
        });
      }
      const result = await dreamService.dismissDreamProposal(botId, body.proposalId);
      res.json(createApiSuccessResponse(result));
    }),
  );

  router.post(
    '/:botId/memory/ops/:opId/undo',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const opId = readRequiredParam(req.params.opId, 'opId');
      const body = parseBody(undoMemoryOpBodySchema, req.body);
      const userId = (req as Request & { user?: { id?: number } }).user?.id;
      const result = await botsService.undoBotMemoryOp(
        botId,
        opId,
        {
          undoOpId: body.undoOpId,
          principal: typeof userId === 'number' ? `user:${userId}` : 'user:unknown',
        },
        memoryManager,
      );
      res.json(createApiSuccessResponse(result));
    }),
  );

  router.get(
    '/:botId/knowledge',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const result = dreamService.listKnowledge(botId);
      res.json(createApiSuccessResponse(result));
    }),
  );

  router.get(
    '/:botId/knowledge/:slug',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const slug = readRequiredParam(req.params.slug, 'slug');
      const note = dreamService.getKnowledgeNote(botId, slug);
      res.json(createApiSuccessResponse({ note }));
    }),
  );

  router.post(
    '/:botId/memory/:recordId/invalidate',
    asyncHandler(async (req: Request, res: Response) => {
      const botId = readRequiredParam(req.params.botId, 'botId');
      const recordId = readRequiredParam(req.params.recordId, 'recordId');
      const body = parseBody(invalidateMemoryBodySchema, req.body);
      const result = await botsService.invalidateBotMemory(
        botId,
        recordId,
        { opId: body.opId },
        memoryManager,
      );
      res.json(createApiSuccessResponse(result));
    }),
  );

  return router;
}

/** Default `/api/bots` router mounted by `server/index.ts`. */
export const botsRoutes = createBotsRouter();
