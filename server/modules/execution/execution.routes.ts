/**
 * Thin transport routes for unified execution:
 * - `/mcp/execution`: Streamable HTTP MCP exposing standard tools
 * - `/api/executions`: JWT REST management surface
 * - `/api/settings/execution`: orchestration settings read/update
 *
 * Consumers: `execution.module.ts`.
 */

import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import type { ExecutionCaller, ExecutionTaskState } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import { resolveMcpCaller, revokeAllCoordinatorTokens } from './execution-auth.service.js';
import type { createExecutionKernel } from './execution-kernel.service.js';
import { getExecutionSettings, permissionModeSchema, updateExecutionSettings } from './execution-settings.service.js';

type Kernel = ReturnType<typeof createExecutionKernel>;

const identifier = z.string().min(1).max(200).regex(/^[a-zA-Z0-9_-]+$/);
const taskStateSchema = z.enum([
  'queued',
  'preparing',
  'running',
  'waiting_approval',
  'succeeded',
  'failed',
  'cancelled',
  'interrupted',
]);
const notifyModeSchema = z.enum(['each', 'batch', 'none']);
const workspaceModeSchema = z.enum(['worktree', 'inplace']);

const singleDispatchShape = {
  requestId: identifier.describe('幂等请求标识（同主体唯一，重复提交相同参数返回已有任务）。'),
  provider: z.string().min(1).max(50),
  prompt: z.string().min(1).max(1_000_000),
  model: z.string().min(1).max(200).optional(),
  effort: z.string().min(1).max(64).optional(),
  projectPath: z.string().min(1).max(4096).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  workspaceMode: workspaceModeSchema.optional().describe('工作区模式：worktree 为独立工作树（聊天总控默认），inplace 直接在目标目录执行。'),
  branch: z.string().min(1).max(200).optional(),
  baseBranch: z.string().min(1).max(200).optional(),
  permissionMode: permissionModeSchema.optional(),
  batchId: identifier.optional().describe('批次标识；与 tasks[] 同用时自动封存，逐个派发同批次时配合 expectedBatchCount 或 task_batch_seal 触发整批回投。'),
  expectedBatchCount: z.number().int().min(1).max(100).optional().describe('逐个派发同批次时的预期任务总数，达到该数量且全部终态后自动合并回投。'),
  notifyMode: notifyModeSchema.optional().describe('终态回投方式：each 每项完成立即回投；batch 整批全部终态后合并回投一次；none 关闭自动回投（适用于发后不管）。聊天总控省略时单发默认 each、批量默认 batch。'),
  timeoutSec: z.number().int().min(30).max(14_400).optional(),
  skipWorktreeInit: z.boolean().optional(),
};

const batchItemSchema = z.object(singleDispatchShape).strict();

function readRequestUserId(req: express.Request): number | null {
  const user = (req as express.Request & { user?: { id?: number | string } }).user;
  if (!user || user.id === undefined || user.id === null) return null;
  const parsed = Number(user.id);
  return Number.isFinite(parsed) ? parsed : null;
}

function toUiCaller(req: express.Request): ExecutionCaller & { userId: number } {
  const userId = readRequestUserId(req);
  if (userId === null) throw new AppError('未登录', { code: 'UNAUTHORIZED', statusCode: 401 });
  return {
    principalKey: `ui:${userId ?? 'default'}`,
    callerType: 'ui',
    userId,
  };
}

function sendHttpError(res: express.Response, error: unknown): void {
  if (error instanceof AppError) {
    res.status(error.statusCode ?? 400).json({
      error: error.message,
      code: error.code,
      ...(error.details !== undefined ? { details: error.details } : {}),
    });
    return;
  }
  if (error instanceof z.ZodError) {
    res.status(400).json({ error: error.message, code: 'VALIDATION_ERROR', details: error.issues });
    return;
  }
  // Same contract as server/error-response.ts: an unclassified failure is a
  // generic 500 — the raw message (fs/git text may carry paths) stays in the
  // server log only.
  console.error('[Execution] 未分类错误', error);
  res.status(500).json({ error: '执行操作失败', code: 'EXECUTION_INTERNAL_ERROR' });
}

function registerMcpTools(server: McpServer, kernel: Kernel, caller: ExecutionCaller): void {
  const wrap = (handler: (input: Record<string, unknown>) => Promise<unknown> | unknown) =>
    async (input: Record<string, unknown>) => {
      try {
        const data = await handler(input);
        return {
          content: [{ type: 'text' as const, text: JSON.stringify(data) }],
          structuredContent: (typeof data === 'object' && data !== null ? data : { result: data }) as Record<string, unknown>,
        };
      } catch (error) {
        const payload = error instanceof AppError
          ? { error: error.message, code: error.code, ...(error.details !== undefined ? { details: error.details } : {}) }
          : { error: error instanceof Error ? error.message : '执行操作失败' };
        return {
          isError: true,
          content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
        };
      }
    };

  // ---------------- Standard Tools (zero credential parameters) ----------------
  server.registerTool(
    'task_capabilities',
    {
      title: '查询编排能力',
      description: '查询可执行引擎、模型、并发槽位余量与 Worker/Coordinator 角色支持。',
      inputSchema: { provider: z.string().min(1).max(50).optional() },
      annotations: { title: '查询编排能力', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrap(input => kernel.getCapabilities(typeof input.provider === 'string' ? input.provider : undefined, caller)),
  );

  server.registerTool(
    'task_dispatch',
    {
      title: '派发编排任务',
      description: '异步派发单项或批量任务，默认在终态自动回投结果通知唤醒当前会话，派发后直接结束当前回合等待回投即可。这是服务端编排接口：鉴权、目录范围和权限上限都在服务端校验，Worker 由服务端启动，与调用方本地的沙箱或文件写权限无关，选独立工作树时不会改动调用方的工作目录。permissionMode 是服务端授权给 Worker 的档位，只能与总控当前权限持平或更低。聊天总控限当前项目，默认继承当前权限并使用独立工作树。inplace 会直接影响已有目录。effort 可选指定该 Worker 的思考等级，取值以目标模型声明的档位为准（各家词表不同，如 GLM 含 xhigh/max、Codex 为 minimal..high）；不在档位表内的值回落引擎默认，返回里的 effort 是实际生效值。总控应显式传值（通常与自身会话当前档位一致），单发与 tasks 批量项均支持。timeoutSec 为无活动超时（秒），持续有引擎事件输出自动续期，等待审批期间暂停计时。',
      inputSchema: {
        ...singleDispatchShape,
        requestId: singleDispatchShape.requestId.optional(),
        provider: singleDispatchShape.provider.optional(),
        prompt: singleDispatchShape.prompt.optional(),
        tasks: z.array(batchItemSchema).min(1).max(20).optional().describe('批量派发任务列表（1–20 项）；传入时必须同时提供顶层 batchId，服务端会自动封存该批次并在全部任务终态后按 batch 模式回投。'),
      },
      annotations: { title: '派发编排任务', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrap(async (input) => {
      if (Array.isArray(input.tasks)) {
        const batchId = typeof input.batchId === 'string' ? input.batchId : '';
        if (!batchId) {
          throw new AppError('批量派发 tasks[] 必须提供 batchId', { code: 'INVALID_INPUT', statusCode: 400 });
        }
        return kernel.dispatchBatch({
          batchId,
          tasks: z.array(batchItemSchema).parse(input.tasks),
        }, caller);
      }
      const parsed = batchItemSchema.parse(input);
      return kernel.dispatchTask(parsed, caller);
    }),
  );

  server.registerTool(
    'task_batch_seal',
    {
      title: '封存任务批次',
      description: '显式封存逐个派发的批次，待全部任务终态后一次性合并回投（使用 task_dispatch 的 tasks[] 批量派发时已自动封存）。',
      inputSchema: { batchId: identifier },
      annotations: { title: '封存任务批次', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrap((input) => kernel.sealBatch(identifier.parse(input.batchId), caller)),
  );

  server.registerTool(
    'task_continue',
    {
      title: '续跑返工任务',
      description: '异步在原 worker 会话与原工作树上严格续跑返工，完成后自动回投新一轮结果，排入后结束当前回合等待回投即可；成功排队后自动确认上一轮结果。effort 取值以目标模型声明的档位为准，无效值回落引擎默认；未传沿用任务既有值。timeoutSec 为无活动超时（秒），持续有事件输出自动续期，等待审批期间暂停计时。',
      inputSchema: {
        taskId: identifier,
        requestId: identifier,
        prompt: z.string().min(1).max(1_000_000),
        model: z.string().min(1).max(200).optional(),
        effort: z.string().min(1).max(64).optional(),
        permissionMode: permissionModeSchema.optional(),
        timeoutSec: z.number().int().min(30).max(14_400).optional(),
      },
      annotations: { title: '续跑返工任务', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrap(async (input) => (await kernel.continueTask({
      taskId: identifier.parse(input.taskId),
      requestId: identifier.parse(input.requestId),
      prompt: z.string().min(1).max(1_000_000).parse(input.prompt),
      model: typeof input.model === 'string' ? input.model : undefined,
      effort: typeof input.effort === 'string' ? input.effort : undefined,
      permissionMode: input.permissionMode !== undefined ? permissionModeSchema.parse(input.permissionMode) : undefined,
      timeoutSec: typeof input.timeoutSec === 'number' ? input.timeoutSec : undefined,
    }, caller)).run),
  );

  const resultRef = z.object({ taskId: identifier, runId: identifier }).strict();
  const resultList = z.array(resultRef).min(1).max(100);
  server.registerTool(
    'task_ack',
    {
      title: '确认任务结果',
      description: '主动处理完终态结果后，传 taskId 和 runId，或批量传 results 数组（1–100 项），二选一。仅停止待投递通知，不更改任务状态。返工、合并和清理成功时自动确认。changed 表示本次是否更新通知。',
      inputSchema: { ...resultRef.partial().shape, results: resultList.optional() },
      annotations: { title: '确认任务结果', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrap((input) => {
      const parsed = z.union([resultRef, z.object({ results: resultList }).strict()]).parse(input);
      return kernel.acknowledgeResults('results' in parsed ? parsed.results : [parsed], caller);
    }),
  );

  server.registerTool(
    'task_get',
    {
      title: '查询任务详情',
      description: '查询任务详情、客观 Git 摘要、最新回复与字节游标分页事件。查询不会确认回调，主动处理结果后调用 task_ack。',
      inputSchema: {
        taskId: identifier.optional().describe('任务标识，与 runId 二选一。'),
        runId: identifier.optional().describe('轮次标识，与 taskId 二选一。'),
        cursor: z.number().int().nonnegative().optional().describe('事件字节游标，用于增量拉取后续事件。'),
        includeEvents: z.boolean().optional().describe('是否返回分页事件，默认 true；仅查看状态与摘要时可设为 false。'),
      },
      annotations: { title: '查询任务详情', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrap((input) => kernel.getTask({
      taskId: typeof input.taskId === 'string' ? input.taskId : undefined,
      runId: typeof input.runId === 'string' ? input.runId : undefined,
      cursor: typeof input.cursor === 'number' ? input.cursor : 0,
      includeEvents: input.includeEvents !== false,
    }, caller)),
  );

  server.registerTool(
    'task_list',
    {
      title: '列出编排任务',
      description: '列出当前主体名下的任务。',
      inputSchema: {
        projectPath: z.string().min(1).max(4096).optional(),
        batchId: identifier.optional(),
        states: z.array(taskStateSchema).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
      annotations: { title: '列出编排任务', readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrap((input) => kernel.listTasks({
      projectPath: typeof input.projectPath === 'string' ? input.projectPath : undefined,
      batchId: typeof input.batchId === 'string' ? input.batchId : undefined,
      states: Array.isArray(input.states) ? input.states as ExecutionTaskState[] : undefined,
      limit: typeof input.limit === 'number' ? input.limit : undefined,
    }, caller)),
  );

  server.registerTool(
    'task_cancel',
    {
      title: '取消编排任务',
      description: '取消任务或尚未启动的 requestId（按主体落取消墓碑）。',
      inputSchema: {
        taskId: identifier.optional(),
        runId: identifier.optional(),
        requestId: identifier.optional(),
        reason: z.string().max(500).optional(),
      },
      annotations: { title: '取消编排任务', readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    wrap((input) => kernel.cancelTask({
      taskId: typeof input.taskId === 'string' ? input.taskId : undefined,
      runId: typeof input.runId === 'string' ? input.runId : undefined,
      requestId: typeof input.requestId === 'string' ? input.requestId : undefined,
      reason: typeof input.reason === 'string' ? input.reason : undefined,
    }, caller)),
  );

  server.registerTool(
    'task_merge',
    {
      title: '合并任务分支',
      description: '受控合并终态任务的 worktree 分支回固化目标分支（同仓串行锁，遇冲突自动回滚），合并成功后自动确认该轮结果。',
      inputSchema: {
        taskId: identifier,
        expectedHeadSha: z.string().min(7).max(64).optional(),
        squash: z.boolean().optional(),
        message: z.string().max(2000).optional(),
        removeAfterMerge: z.boolean().optional(),
        deleteBranch: z.boolean().optional(),
      },
      annotations: { title: '合并任务分支', readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    },
    wrap((input) => kernel.mergeTask({
      taskId: identifier.parse(input.taskId),
      expectedHeadSha: typeof input.expectedHeadSha === 'string' ? input.expectedHeadSha : undefined,
      squash: input.squash === true,
      message: typeof input.message === 'string' ? input.message : undefined,
      removeAfterMerge: input.removeAfterMerge === true,
      deleteBranch: input.deleteBranch === true,
    }, caller)),
  );

  server.registerTool(
    'task_cleanup',
    {
      title: '清理任务工作树',
      description: '清理终态任务的 worktree 与可选分支，成功后自动确认该轮结果。',
      inputSchema: {
        taskId: identifier,
        deleteBranch: z.boolean().optional(),
      },
      annotations: { title: '清理任务工作树', readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
    },
    wrap((input) => kernel.cleanupTask({
      taskId: identifier.parse(input.taskId),
      deleteBranch: input.deleteBranch === true,
    }, caller)),
  );

}

function readJsonRpcMethod(body: unknown): string {
  if (Array.isArray(body)) return 'batch';
  if (typeof body === 'object' && body !== null && 'method' in body && typeof body.method === 'string' && body.method.trim()) {
    return body.method.trim().slice(0, 80);
  }
  return 'unknown';
}

function formatSessionPrefix(sessionId: string | undefined): string | undefined {
  if (!sessionId) return undefined;
  return sessionId.slice(0, 12);
}

/** Creates the Streamable HTTP MCP router mounted at `/mcp/execution`. */
export function createExecutionMcpRouter(options: {
  externalToken: string | undefined;
  /** Reads the managed bridge token per request: it is only created at the
   * first registration, which can happen long after this module was built. */
  managedToken?: () => string | undefined;
  externalRoots: () => string[];
  isSessionBusy: (sessionId: string) => boolean;
  defaultUserId: () => number | null;
  kernel: () => Kernel;
}): express.Router {
  const router = express.Router();
  router.use((req, res, next) => {
    const rpcMethod = readJsonRpcMethod(req.body);
    // Only accept direct localhost non-browser requests with no proxy headers.
    const peer = req.socket.remoteAddress;
    const hasOrigin = Boolean(req.headers.origin);
    const hasForwardedHeader = ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'cf-connecting-ip']
      .some((name) => req.headers[name] !== undefined);
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer ?? '') || hasOrigin
      || !['localhost', '127.0.0.1', '[::1]'].includes(req.hostname)
      || hasForwardedHeader) {
      console.warn('[ExecutionMCP] 拒绝请求', {
        reason: 'origin_or_peer_forbidden',
        status: 403,
        method: rpcMethod,
        peer: peer ?? 'unknown',
        hostname: req.hostname,
        hasOrigin,
        hasForwardedHeader,
      });
      res.status(403).json({ error: '执行 MCP 仅接受本机非浏览器请求' });
      return;
    }
    const rawSessionHeader = req.headers['x-cloudcli-execution-session'];
    const sessionHeader = typeof rawSessionHeader === 'string' && rawSessionHeader.trim()
      ? rawSessionHeader.trim()
      : undefined;
    const managedToken = options.managedToken?.();
    const caller = resolveMcpCaller({
      authorizationHeader: req.headers.authorization,
      externalToken: options.externalToken,
      managedToken,
      sessionHeader,
      externalRoots: options.externalRoots(),
      defaultUserId: options.defaultUserId,
    });
    const sessionNotBusy = Boolean(caller && caller.callerType === 'session' && !options.isSessionBusy(caller.coordinatorSessionId!));
    if (!caller || sessionNotBusy) {
      const hasStaticConfig = Boolean(options.externalToken && options.externalToken.length >= 32);
      const hasAuthHeader = Boolean(req.headers.authorization);
      const status = hasStaticConfig || hasAuthHeader ? 401 : 503;
      console.warn('[ExecutionMCP] 拒绝请求', {
        reason: sessionNotBusy ? 'session_not_busy' : 'caller_not_resolved',
        status,
        method: rpcMethod,
        sessionPrefix: formatSessionPrefix(sessionHeader),
        hasAuthHeader,
        hasExternalToken: hasStaticConfig,
        hasManagedToken: Boolean(managedToken && managedToken.length >= 32),
      });
      res.status(status).json({
        error: status === 401 ? '执行 MCP 令牌无效' : '执行 MCP 未启用',
      });
      return;
    }
    (req as express.Request & { executionCaller?: ExecutionCaller }).executionCaller = caller;
    next();
  });

  router.post('/', async (req, res) => {
    let server: McpServer | undefined;
    try {
      const caller = (req as express.Request & { executionCaller?: ExecutionCaller }).executionCaller!;
      const kernel = options.kernel();
      server = new McpServer(
        { name: 'cloudcli-execution', version: '2.0.0' },
        {
          instructions: '异步任务编排服务：通过 task_dispatch 派发后任务在后台运行，默认在单任务（each）或整批（batch）进入终态时由服务端自动回投结果通知唤醒当前会话；常规编排在派发完成后直接结束当前回合等待回投即可。',
        },
      );
      registerMcpTools(server, kernel, caller);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.once('close', () => {
        void server?.close().catch((error: unknown) => console.error('[ExecutionMCP] 传输关闭失败', error));
      });
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      console.error('[ExecutionMCP] 请求处理失败', error);
      if (!res.headersSent) res.status(503).json({ error: '执行 MCP 不可用，请检查服务端配置和日志' });
      await server?.close();
    }
  });

  router.all('/', (_req, res) => res.status(405).end());
  return router;
}

/** Creates the JWT-authenticated REST router mounted at `/api/executions`. */
export function createExecutionRestRouter(options: { kernel: () => Kernel }): express.Router {
  const router = express.Router();

  router.get('/capabilities', async (req, res) => {
    try {
      const provider = typeof req.query.provider === 'string' ? req.query.provider : undefined;
      res.json(await options.kernel().getCapabilities(provider));
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  router.get('/callbacks', (req, res) => {
    try {
      const status = z.enum(['pending', 'claimed', 'sending', 'delivered', 'reply_failed', 'cancelled', 'acknowledged', 'needs_review']).optional().parse(req.query.status);
      const coordinatorSessionId = typeof req.query.coordinatorSessionId === 'string' ? req.query.coordinatorSessionId : undefined;
      const limit = z.coerce.number().int().min(1).max(500).optional().parse(req.query.limit);
      const userId = toUiCaller(req).userId;
      res.json({ callbacks: options.kernel().listCallbacks({ status, coordinatorSessionId, userId, limit }) });
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  router.post('/callbacks/:callbackId/retry', (req, res) => {
    try {
      res.json({ callback: options.kernel().retryCallback(req.params.callbackId, toUiCaller(req).userId) });
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  router.post('/callbacks/:callbackId/dismiss', (req, res) => {
    try {
      res.json({ callback: options.kernel().dismissCallback(req.params.callbackId, toUiCaller(req).userId) });
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  router.post('/records/cleanup', async (req, res) => {
    try {
      res.json(await options.kernel().deleteTerminalTaskRecords(toUiCaller(req)));
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  router.get('/', (req, res) => {
    try {
      const stateParam = typeof req.query.state === 'string' ? req.query.state : undefined;
      const states = stateParam ? z.array(taskStateSchema).parse(stateParam.split(',')) : undefined;
      const limit = z.coerce.number().int().min(1).max(500).optional().parse(req.query.limit);
      res.json(options.kernel().listTasks({
        projectPath: typeof req.query.projectPath === 'string' ? req.query.projectPath : undefined,
        coordinatorSessionId: typeof req.query.coordinatorSessionId === 'string' ? req.query.coordinatorSessionId : undefined,
        batchId: typeof req.query.batchId === 'string' ? req.query.batchId : undefined,
        states,
        limit,
      }, toUiCaller(req)));
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  router.post('/', async (req, res) => {
    try {
      const parsed = batchItemSchema.parse(req.body);
      const task = await options.kernel().dispatchTask(parsed, toUiCaller(req));
      res.status(201).json(task);
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  router.get('/:taskId', (req, res) => {
    try {
      res.json(options.kernel().getTask({ taskId: req.params.taskId, includeEvents: false }, toUiCaller(req)));
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  router.get('/:taskId/runs/:runId/events', (req, res) => {
    try {
      const cursor = typeof req.query.cursor === 'string' ? Number.parseInt(req.query.cursor, 10) : 0;
      const result = options.kernel().getTask({
        taskId: req.params.taskId,
        runId: req.params.runId,
        cursor: Number.isFinite(cursor) && cursor >= 0 ? cursor : 0,
        includeEvents: true,
      }, toUiCaller(req));
      res.json({ events: result.events, cursor: result.cursor, hasMore: result.hasMore });
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  router.post('/:taskId/continue', async (req, res) => {
    try {
      const body = z.object({
        requestId: identifier,
        prompt: z.string().min(1).max(1_000_000),
        model: z.string().min(1).max(200).optional(),
        effort: z.string().min(1).max(64).optional(),
        permissionMode: permissionModeSchema.optional(),
        timeoutSec: z.number().int().min(30).max(14_400).optional(),
      }).strict().parse(req.body);
      res.json(await options.kernel().continueTask({ taskId: req.params.taskId, ...body }, toUiCaller(req)));
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  router.post('/:taskId/approval', (req, res) => {
    try {
      const body = z.object({ approvalId: z.string().uuid(), approved: z.boolean() }).strict().parse(req.body);
      options.kernel().decideApproval(req.params.taskId, body.approvalId, body.approved, toUiCaller(req));
      res.json({ ok: true });
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  router.post('/:taskId/cancel', async (req, res) => {
    try {
      const body = z.object({ reason: z.string().max(500).optional(), confirmStopped: z.boolean().optional() }).strict().parse(req.body ?? {});
      res.json(await options.kernel().cancelTask({ taskId: req.params.taskId, ...body }, toUiCaller(req)));
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  router.post('/:taskId/merge', async (req, res) => {
    try {
      const body = z.object({
        expectedHeadSha: z.string().min(7).max(64).optional(),
        squash: z.boolean().optional(),
        message: z.string().max(2000).optional(),
        removeAfterMerge: z.boolean().optional(),
        deleteBranch: z.boolean().optional(),
      }).strict().parse(req.body ?? {});
      res.json(await options.kernel().mergeTask({ taskId: req.params.taskId, ...body }, toUiCaller(req)));
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  router.delete('/:taskId', async (req, res) => {
    try {
      res.json(await options.kernel().deleteTaskRecord({ taskId: req.params.taskId }, toUiCaller(req)));
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  router.post('/:taskId/cleanup', async (req, res) => {
    try {
      const body = z.object({
        deleteBranch: z.boolean().optional(),
        force: z.boolean().optional(),
        confirmDelete: z.boolean().optional(),
      }).strict().parse(req.body ?? {});
      res.json(await options.kernel().cleanupTask({ taskId: req.params.taskId, ...body }, toUiCaller(req)));
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  return router;
}

/** Creates the JWT-authenticated settings router mounted at `/api/settings/execution`. */
export function createExecutionSettingsRouter(onChange: () => void): express.Router {
  const router = express.Router();
  router.get('/', (_req, res) => {
    res.json(getExecutionSettings());
  });
  router.put('/', (req, res) => {
    try {
      const settings = updateExecutionSettings(req.body);
      if (!settings.enabled) revokeAllCoordinatorTokens();
      onChange();
      res.json(settings);
    } catch (error) {
      sendHttpError(res, error);
    }
  });
  return router;
}
