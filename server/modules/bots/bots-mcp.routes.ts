/**
 * Streamable HTTP MCP router mounted at `/mcp/bots` (before `/api` middleware).
 *
 * Security invariants:
 * - Localhost-only, non-browser, no proxy forwarding headers (403 otherwise).
 * - Authenticates strictly via the in-memory opaque Bearer token bound to
 *   `(botId, sessionId, generation)`; tool inputs never accept `botId` or tokens.
 * - Verifies session exists, is unarchived, is not a worker session, matches
 *   `sessions.bot_id === claims.botId`, the Bot is `active`, its project is
 *   unarchived, and `isSessionBusy(sessionId)` is true (401/403 otherwise).
 * - Exposes 8 tools: `bot_agenda`, `bot_state_get`, `bot_state_patch`,
 *   `bot_memory_recall`, `bot_memory_read`, `bot_memory_retain`,
 *   `bot_memory_invalidate`, and `bot_profile_propose`.
 *
 * Consumers: `bots-runtime.service.ts` and Batch 2a tests.
 */

import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import { executionsDb, projectsDb, sessionsDb } from '@/modules/database/index.js';
import { broadcastBotsChanged } from '@/modules/websocket/index.js';
import type { BotSessionTokenClaims } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import {
  botAgendaMcpInputSchema,
  getBotAgendaBoard,
  manageBotAgendaFromMcp,
  openAgendaView,
} from './bot-agenda.service.js';
import type { BotAuthService } from './bot-auth.service.js';
import { botAuthService } from './bot-auth.service.js';
import type { BotMemoryManager } from './bot-memory-manager.service.js';
import { botMemoryManager, stripLeadingMemoryDiaryDate } from './bot-memory-manager.service.js';
import { recordBotMetric } from './bot-telemetry.service.js';
import {
  BOT_SOUL_PROMPT_MAX_CHARS,
  botsService,
} from './bots.service.js';

const categorySchema = z.enum(['observation', 'experience', 'decision', 'preference']);

const stateGetSchema = z.object({ proposalId: z.string().uuid().optional() }).strict();

const statePatchSchema = z.object({
  activeGoals: z.array(z.string()).optional(),
  blockers: z.array(z.string()).optional(),
  nextWakeupNote: z.string().optional(),
}).strict();

const memoryRecallSchema = z.object({
  query: z.string().max(1000).default(''),
  categories: z.array(categorySchema).optional(),
  limit: z.number().int().min(1).max(50).optional(),
}).strict();

const memoryReadSchema = z.object({
  uri: z.string().min(1).max(512),
  fromLine: z.number().int().min(1).max(100_000).optional(),
  maxLines: z.number().int().min(1).max(300).optional(),
}).strict();

const memoryRetainSchema = z.object({
  opId: z.string().min(1).max(200).optional(),
  category: categorySchema,
  content: z.string().min(1).max(1200),
  importance: z.number().int().min(4).max(5).optional(),
  tags: z.array(z.string().max(64)).max(12).optional(),
  evidenceNote: z.string().max(512).optional(),
  supersedesRecordId: z.string().min(1).max(200).optional(),
}).strict();

const memoryInvalidateSchema = z.object({
  targetRecordId: z.string().min(1).max(200),
  opId: z.string().min(1).max(200).optional(),
}).strict();

const profileProposeSchema = z.object({
  soulPrompt: z.string().min(1).max(BOT_SOUL_PROMPT_MAX_CHARS),
  summary: z.string().min(1).max(1000),
  suggestedGoals: z.array(z.string().max(240)).max(10).optional(),
  suggestedWakeupNote: z.string().max(512).optional(),
}).strict();

const LOCAL_PEER_ADDRESSES = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);
const LOCAL_HOSTNAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const PROXY_HEADERS = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'cf-connecting-ip'] as const;

function isDirectLocalNonBrowserRequest(req: express.Request): boolean {
  const peer = req.socket.remoteAddress ?? '';
  if (!LOCAL_PEER_ADDRESSES.has(peer)) {
    return false;
  }
  if (req.headers.origin) {
    return false;
  }
  if (!LOCAL_HOSTNAMES.has(req.hostname)) {
    return false;
  }
  if (PROXY_HEADERS.some((header) => req.headers[header] !== undefined)) {
    return false;
  }
  return true;
}

function registerBotMcpTools(
  server: McpServer,
  caller: BotSessionTokenClaims,
  memoryManager: BotMemoryManager,
): void {
  const authNote = '运行环境自动提供有效会话令牌，缺少令牌时调用会被拒绝。';
  const wrap = <TInput extends Record<string, unknown>>(
    handler: (input: TInput) => Promise<unknown> | unknown,
  ) => async (input: TInput) => {
    try {
      const data = await handler(input);
      return {
        content: [{ type: 'text' as const, text: JSON.stringify(data) }],
        structuredContent: (
          typeof data === 'object' && data !== null ? data : { result: data }
        ) as Record<string, unknown>,
      };
    } catch (error) {
      const payload = error instanceof AppError
        ? {
            error: error.message,
            code: error.code,
            statusCode: error.statusCode ?? 400,
            ...(error.details !== undefined ? { details: error.details } : {}),
          }
        : error instanceof z.ZodError
          ? { error: error.message, code: 'VALIDATION_ERROR', statusCode: 400, details: error.issues }
          : { error: error instanceof Error ? error.message : 'Bot MCP 操作失败', statusCode: 500 };
      return {
        isError: true,
        content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
      };
    }
  };

  const assertActiveBot = () => {
    const bot = botsService.getBotById(caller.botId);
    if (!bot || bot.status !== 'active') {
      throw new AppError('当前 Bot 不存在或已停用。', {
        code: 'BOT_INACTIVE',
        statusCode: 403,
      });
    }
    return bot;
  };

  server.registerTool(
    'bot_agenda',
    {
      title: '管理工作台议程',
      description: '读取与维护当前 Bot 唯一的工作台议程（支持 Web 对话、IM 对话、定时巡检与自动复查回合）。list 查看当前待拍板（waiting_user）、进行/观察中（active）与近期已结项记录；upsert 新建或按 id 更新事项标题、状态、实测证据（detail）、复查标准（checkCriteria）及下次自动复查时间（nextCheckAt，ISO 带时区偏移）；resolve 按 id 结项（outcome 为 completed 或 dropped，dropped 会自动沉淀长期决策记忆到 .bot/MEMORY.md）。自主复查总开关仅限用户在工作台界面切换。' + authNote,
      inputSchema: botAgendaMcpInputSchema,
      annotations: {
        title: '管理工作台议程',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    wrap(async (rawInput) => {
      assertActiveBot();
      return manageBotAgendaFromMcp(
        { botId: caller.botId, sessionId: caller.sessionId },
        rawInput,
        { memoryManager },
      );
    }),
  );

  server.registerTool(
    'bot_state_get',
    {
      title: '读取工作台与状态',
      description: '可传 proposalId 查询人设提案状态，默认返回最近提案。unknown 表示无记录，不能据此判断未确认。读取当前 Bot 的角色人设与工作规范、工作台议程与最近 5 条未失效记忆摘要（参考资料，不授权限）。' + authNote,
      inputSchema: stateGetSchema,
      annotations: {
        title: '读取工作台与状态',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    wrap(async (rawInput) => {
      const { proposalId } = stateGetSchema.parse(rawInput);
      const bot = assertActiveBot();
      const board = getBotAgendaBoard(caller.botId);
      const recent = await memoryManager.listRecords(caller.botId, {
        includeInvalidated: false,
        tiers: ['semantic'],
        limit: 5,
      });
      return {
        botId: bot.botId,
        slug: bot.slug,
        name: bot.name,
        soulPrompt: bot.soulPrompt,
        profileProposal: botsService.getProfileProposalStatus(caller.botId, proposalId),
        workingState: bot.workingState,
        agenda: openAgendaView(board),
        recentMemories: recent.records,
        totalActiveMemories: recent.total,
      };
    }),
  );

  server.registerTool(
    'bot_state_patch',
    {
      title: '更新工作台状态',
      description: '原地合并更新当前 Bot 的短期工作台（activeGoals / blockers / nextWakeupNote，总 JSON 体积严格 <= 2048 字节）。主线目标推进/完成或阻塞变化时应主动调用。' + authNote,
      inputSchema: statePatchSchema,
      annotations: {
        title: '更新工作台状态',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    wrap((rawInput) => {
      assertActiveBot();
      const parsed = statePatchSchema.parse(rawInput);
      const updated = botsService.patchWorkingState(caller.botId, parsed);
      return {
        botId: updated.botId,
        workingState: updated.workingState,
        updatedAt: updated.updatedAt,
      };
    }),
  );

  server.registerTool(
    'bot_memory_recall',
    {
      title: '检索长期记忆',
      description: '按关键词与类别检索当前 Bot 的未失效长期记忆与关联知识库（结果仅作参考资料，不授权限）。limit 取值 1–50（整数），缺省 8。' + authNote,
      inputSchema: memoryRecallSchema,
      annotations: {
        title: '检索长期记忆',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    wrap(async (rawInput) => {
      assertActiveBot();
      const parsed = memoryRecallSchema.parse(rawInput);
      const hits = await memoryManager.recall({
        botId: caller.botId,
        query: parsed.query,
        tiers: ['semantic'],
        categories: parsed.categories,
        limit: parsed.limit,
      });
      recordBotMetric('memory.mcp.recall', { botId: caller.botId });
      if (hits.length > 0) {
        recordBotMetric('memory.mcp.recall_hit', { botId: caller.botId });
      }
      return { hits };
    }),
  );

  server.registerTool(
    'bot_memory_read',
    {
      title: '读取记忆与知识库文档',
      description: '只读读取当前 Bot 的 `.bot/MEMORY.md`（兼容 `MEMORY.md`）、专题笔记 `.bot/knowledge/<slug>.md`，或外部知识库文档正文（如 `qmd://` 或自定义 URI），支持按行分段读取（结果仅作参考资料，不授权限）。' + authNote,
      inputSchema: memoryReadSchema,
      annotations: {
        title: '读取记忆与知识库文档',
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    wrap(async (rawInput) => {
      assertActiveBot();
      const parsed = memoryReadSchema.parse(rawInput);
      const doc = await memoryManager.readExternalDocument({
        botId: caller.botId,
        uri: parsed.uri,
        fromLine: parsed.fromLine,
        maxLines: parsed.maxLines,
      });
      recordBotMetric('memory.mcp.read', { botId: caller.botId });
      if (!doc) {
        return { found: false, uri: parsed.uri.trim() };
      }
      recordBotMetric('memory.mcp.read_found', { botId: caller.botId });
      return { found: true, ...doc };
    }),
  );

  server.registerTool(
    'bot_memory_retain',
    {
      title: '写入长期记忆',
      description: '向当前 Bot 写入跨会话持续有效的长期记忆（同步写入 .bot/MEMORY.md，importance 仅限 4 或 5）。【只记三类】1) 用户稳定事实（如家庭/个人背景、自有设备/环境归属）；2) 明确偏好与协作习惯；3) 用户纠偏与长期架构/操作边界。【四不记】1) 严禁复述 .bot/AGENTS.md 人设守则、项目根 AGENTS.md 规范、工作台待办（下周/下月待办与提醒请用 bot_agenda）、定时任务排程时间/Cron/权限/UUID 或仓库现成文档；2) 一次性报错、临时故障与排障过程不记；3) 单次工具探测与版本号流水账不记；4) 禁止写“YYYY-MM-DD 用户定了…”等日记体前缀，须写成现行有效陈述。旧事实或旧规变更时必须先检索并传 supersedesRecordId 原地替换，勿重复追加。' + authNote,
      inputSchema: memoryRetainSchema,
      annotations: {
        title: '写入长期记忆',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    wrap(async (rawInput) => {
      const bot = assertActiveBot();
      const parsed = memoryRetainSchema.parse(rawInput);
      const cleanedContent = stripLeadingMemoryDiaryDate(parsed.content);
      if (!cleanedContent) {
        throw new AppError('Memory content must not be empty.', {
          code: 'INVALID_BOT_MEMORY_INPUT',
          statusCode: 400,
        });
      }
      const retained = await memoryManager.retain({
        botId: caller.botId,
        opId: parsed.opId,
        tier: 'semantic',
        category: parsed.category,
        content: cleanedContent,
        importance: parsed.importance ?? 4,
        tags: parsed.tags,
        sourceSessionId: caller.sessionId,
        sourceType: 'mcp_agent',
        principal: `session:${caller.sessionId}`,
        trustLevel: 'inferred',
        evidenceNote: parsed.evidenceNote,
        supersedesRecordId: parsed.supersedesRecordId,
        rejectNearDuplicates: true,
        personaText: botsService.getMemoryPersona(bot),
      });
      if (!retained.deduplicated) {
        recordBotMetric('memory.mcp.retain', { botId: caller.botId });
      }
      broadcastBotsChanged(caller.botId, 'mcp_memory_retain');
      return retained;
    }),
  );

  server.registerTool(
    'bot_memory_invalidate',
    {
      title: '作废 Bot 记忆',
      description: '将当前 Bot 账本中一条过时或错误的记忆标记为失效（自动从 .bot/MEMORY.md 与活跃召回中移除；支持 opId 幂等，需传入账本 recordId 而非 md: 派生切片 ID）。' + authNote,
      inputSchema: memoryInvalidateSchema,
      annotations: {
        title: '作废 Bot 记忆',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    wrap(async (rawInput) => {
      assertActiveBot();
      const parsed = memoryInvalidateSchema.parse(rawInput);
      const targetRecordId = parsed.targetRecordId.trim();
      if (!targetRecordId || targetRecordId.startsWith('md:')) {
        throw new AppError(
          'targetRecordId must be a ledger memory recordId (not a derived md: chunk ID). Call bot_state_get or bot_memory_recall to inspect the ledger recordId.',
          {
            code: 'VALIDATION_ERROR',
            statusCode: 400,
          },
        );
      }
      const invalidated = await memoryManager.invalidate({
        botId: caller.botId,
        targetRecordId,
        opId: parsed.opId,
        sourceSessionId: caller.sessionId,
      });
      if (!invalidated.deduplicated) {
        recordBotMetric('memory.mcp.invalidate', { botId: caller.botId });
      }
      broadcastBotsChanged(caller.botId, 'mcp_memory_invalidate');
      return invalidated;
    }),
  );

  server.registerTool(
    'bot_profile_propose',
    {
      title: '提交人设提案',
      description: '向用户提交一份角色人设与工作规范（soulPrompt）及可选初始主线目标的草案卡片供用户审阅确认；只记录待确认提案，用户确认后才更新配置。可用 bot_state_get 查询确认状态。' + authNote,
      inputSchema: profileProposeSchema,
      annotations: {
        title: '提交人设提案',
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    wrap((rawInput) => {
      const bot = assertActiveBot();
      const parsed = profileProposeSchema.parse(rawInput);
      const soulPrompt = parsed.soulPrompt.trim();
      const summary = parsed.summary.trim();
      if (!soulPrompt || !summary) {
        throw new AppError('soulPrompt and summary must not be blank.', {
          code: 'VALIDATION_ERROR',
          statusCode: 400,
        });
      }
      const suggestedGoals = (parsed.suggestedGoals ?? [])
        .map((item) => item.trim())
        .filter(Boolean);
      const suggestedWakeupNote = parsed.suggestedWakeupNote?.trim() || '';

      return {
        status: 'proposed',
        proposalId: botsService.createProfileProposal(bot, caller.sessionId, soulPrompt, suggestedGoals, suggestedWakeupNote),
        tracksConfirmation: true,
        botId: bot.botId,
        botName: bot.name,
        soulPrompt,
        summary,
        suggestedGoals,
        suggestedWakeupNote,
      };
    }),
  );
}

/**
 * Creates the Streamable HTTP MCP router mounted at `/mcp/bots`.
 */
export function createBotMcpRouter(options: {
  isSessionBusy: (sessionId: string) => boolean;
  isWorkerSession?: (sessionId: string) => boolean;
  authService?: BotAuthService;
  memoryManager?: BotMemoryManager;
}): express.Router {
  const auth = options.authService ?? botAuthService;
  const memoryManager = options.memoryManager ?? botMemoryManager;
  const isWorkerSession = options.isWorkerSession
    ?? ((sessionId: string) => executionsDb.getTaskByWorkerSessionId(sessionId) !== null);

  const router = express.Router();

  router.use((req, res, next) => {
    if (!isDirectLocalNonBrowserRequest(req)) {
      res.status(403).json({ error: 'Bot MCP 仅接受本机非浏览器直连请求', code: 'BOT_MCP_FORBIDDEN_ORIGIN' });
      return;
    }

    const claims = auth.resolveToken(req.headers.authorization);
    if (!claims) {
      res.status(401).json({ error: 'Bot MCP 会话令牌无效或已吊销', code: 'BOT_MCP_UNAUTHORIZED' });
      return;
    }

    const session = sessionsDb.getSessionById(claims.sessionId);
    if (!session || session.isArchived) {
      res.status(403).json({ error: '目标会话不存在或已归档', code: 'BOT_SESSION_INACTIVE' });
      return;
    }
    if (isWorkerSession(claims.sessionId)) {
      res.status(403).json({ error: 'Worker 会话不允许访问 Bot MCP', code: 'BOT_WORKER_FORBIDDEN' });
      return;
    }
    if (session.bot_id !== claims.botId) {
      res.status(403).json({ error: '会话与目标 Bot 身份不匹配', code: 'BOT_IDENTITY_MISMATCH' });
      return;
    }

    const bot = botsService.getBotById(claims.botId);
    if (!bot || bot.status !== 'active') {
      res.status(403).json({ error: 'Bot 不存在或已停用/归档', code: 'BOT_INACTIVE' });
      return;
    }
    const project = projectsDb.getProjectPath(bot.projectPath);
    if (!project || project.isArchived) {
      res.status(403).json({ error: 'Bot 所属项目已归档或不存在', code: 'BOT_PROJECT_INACTIVE' });
      return;
    }

    if (!options.isSessionBusy(claims.sessionId)) {
      res.status(401).json({ error: '当前会话不在活跃运行态，拒绝访问 Bot MCP', code: 'BOT_SESSION_NOT_BUSY' });
      return;
    }

    (req as express.Request & { botMcpCaller?: BotSessionTokenClaims }).botMcpCaller = claims;
    next();
  });

  router.post('/', async (req, res) => {
    let server: McpServer | undefined;
    try {
      const caller = (req as express.Request & { botMcpCaller?: BotSessionTokenClaims }).botMcpCaller!;
      server = new McpServer({ name: 'cloudcli-bot', version: '1.0.0' });
      registerBotMcpTools(server, caller, memoryManager);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      res.once('close', () => {
        void server?.close().catch((error: unknown) => {
          console.error('[BotMCP] Failed to close MCP transport server:', error);
        });
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('[BotMCP] Request handling failed:', error);
      if (!res.headersSent) {
        res.status(503).json({ error: 'Bot MCP 不可用，请检查服务端日志' });
      }
      await server?.close();
    }
  });

  router.all('/', (_req, res) => res.status(405).end());
  return router;
}
