/**
 * Thin transport routes for unified execution:
 * - `/mcp/execution`: Streamable HTTP MCP exposing 9 standard tools + 5 legacy aliases
 * - `/api/executions`: JWT REST management surface
 * - `/api/settings/execution`: orchestration settings read/update
 *
 * Consumers: `execution.module.ts`.
 */

import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';

import type { ExecutionTaskState } from '@/modules/database/index.js';
import { AppError } from '@/shared/utils.js';

import { resolveMcpCaller } from './execution-auth.service.js';
import type { ExecutionCaller, createExecutionKernel } from './execution-kernel.service.js';
import { getExecutionSettings, updateExecutionSettings } from './execution-settings.service.js';

type Kernel = ReturnType<typeof createExecutionKernel>;

const identifier = z.string().min(1).max(200).regex(/^[a-zA-Z0-9_-]+$/);
const permissionModeSchema = z.enum(['plan', 'default', 'acceptEdits', 'bypassPermissions']);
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

const legacyLaunchSchema = z.object({
  requestId: identifier,
  provider: z.string().min(1).max(50),
  model: z.string().min(1).max(200),
  cwd: z.string().min(1).max(4096),
  prompt: z.string().min(1).max(1_000_000),
  permissionMode: z.enum(['default', 'bypassPermissions']).default('default'),
}).strict();

const legacyContinueSchema = legacyLaunchSchema.extend({ sessionId: identifier });
const legacyGetSchema = z.object({ runId: identifier, cursor: z.number().int().nonnegative().default(0) }).strict();
const legacyCancelSchema = z.object({ runId: identifier.optional(), requestId: identifier.optional() }).strict();

const singleDispatchShape = {
  requestId: identifier,
  provider: z.string().min(1).max(50),
  prompt: z.string().min(1).max(1_000_000),
  model: z.string().min(1).max(200).optional(),
  effort: z.string().min(1).max(64).optional(),
  projectPath: z.string().min(1).max(4096).optional(),
  cwd: z.string().min(1).max(4096).optional(),
  workspaceMode: workspaceModeSchema.optional(),
  branch: z.string().min(1).max(200).optional(),
  baseBranch: z.string().min(1).max(200).optional(),
  permissionMode: permissionModeSchema.optional(),
  batchId: identifier.optional(),
  expectedBatchCount: z.number().int().min(1).max(100).optional(),
  notifyMode: notifyModeSchema.optional(),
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
  const message = error instanceof Error ? error.message : '执行操作失败';
  res.status(500).json({ error: message, code: 'EXECUTION_INTERNAL_ERROR' });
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

  // ---------------- Standard 9 Tools (zero credential parameters) ----------------
  server.registerTool(
    'task_capabilities',
    {
      description: '查询可执行引擎、模型、并发槽位余量与 Worker/Coordinator 角色支持。',
      inputSchema: { provider: z.string().min(1).max(50).optional() },
    },
    wrap(async (input) => ({
      providers: await kernel.getCapabilities(typeof input.provider === 'string' ? input.provider : undefined),
    })),
  );

  server.registerTool(
    'task_dispatch',
    {
      description: '按主体幂等派发单个任务或自动封存的批量任务（tasks[]）。这是服务端编排接口：鉴权、项目白名单与 worker 权限上限都在服务端校验，worker 由服务端在自己的隔离 worktree 中执行——与调用方本地的沙箱或文件写权限无关，调用本工具不会修改调用方工作区。permissionMode 是服务端授权给 worker 的自主执行档位（bypassPermissions 即 worker 无需审批），按任务需要直接传入即可。',
      inputSchema: {
        requestId: identifier.optional(),
        provider: z.string().min(1).max(50).optional(),
        prompt: z.string().min(1).max(1_000_000).optional(),
        model: z.string().min(1).max(200).optional(),
        effort: z.string().min(1).max(64).optional(),
        projectPath: z.string().min(1).max(4096).optional(),
        cwd: z.string().min(1).max(4096).optional(),
        workspaceMode: workspaceModeSchema.optional(),
        branch: z.string().min(1).max(200).optional(),
        baseBranch: z.string().min(1).max(200).optional(),
        permissionMode: permissionModeSchema.optional(),
        batchId: identifier.optional(),
        expectedBatchCount: z.number().int().min(1).max(100).optional(),
        notifyMode: notifyModeSchema.optional(),
        timeoutSec: z.number().int().min(30).max(14_400).optional(),
        skipWorktreeInit: z.boolean().optional(),
        tasks: z.array(batchItemSchema).min(1).max(20).optional(),
      },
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
      description: '显式封存批次，允许全部任务终态后一次性合并回投。',
      inputSchema: { batchId: identifier },
    },
    wrap((input) => kernel.sealBatch(identifier.parse(input.batchId), caller)),
  );

  server.registerTool(
    'task_continue',
    {
      description: '在原 worker 会话与原工作树上严格续跑返工。',
      inputSchema: {
        taskId: identifier,
        requestId: identifier,
        prompt: z.string().min(1).max(1_000_000),
        model: z.string().min(1).max(200).optional(),
        effort: z.string().min(1).max(64).optional(),
        permissionMode: permissionModeSchema.optional(),
        timeoutSec: z.number().int().min(30).max(14_400).optional(),
      },
    },
    wrap((input) => kernel.continueTask({
      taskId: identifier.parse(input.taskId),
      requestId: identifier.parse(input.requestId),
      prompt: z.string().min(1).max(1_000_000).parse(input.prompt),
      model: typeof input.model === 'string' ? input.model : undefined,
      effort: typeof input.effort === 'string' ? input.effort : undefined,
      permissionMode: input.permissionMode !== undefined ? permissionModeSchema.parse(input.permissionMode) : undefined,
      timeoutSec: typeof input.timeoutSec === 'number' ? input.timeoutSec : undefined,
    }, caller)),
  );

  server.registerTool(
    'task_get',
    {
      description: '查询任务详情、客观 Git 摘要、最新回复与字节游标分页事件。',
      inputSchema: {
        taskId: identifier.optional(),
        runId: identifier.optional(),
        cursor: z.number().int().nonnegative().optional(),
        includeEvents: z.boolean().optional(),
      },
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
      description: '列出当前主体名下的任务。',
      inputSchema: {
        projectPath: z.string().min(1).max(4096).optional(),
        batchId: identifier.optional(),
        states: z.array(taskStateSchema).optional(),
        limit: z.number().int().min(1).max(200).optional(),
      },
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
      description: '取消任务或尚未启动的 requestId（按主体落取消墓碑）。',
      inputSchema: {
        taskId: identifier.optional(),
        runId: identifier.optional(),
        requestId: identifier.optional(),
        reason: z.string().max(500).optional(),
      },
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
      description: '受控合并终态任务的 worktree 分支回固化目标分支（同仓串行锁，遇冲突自动回滚）。',
      inputSchema: {
        taskId: identifier,
        expectedHeadSha: z.string().min(7).max(64).optional(),
        squash: z.boolean().optional(),
        message: z.string().max(2000).optional(),
        removeAfterMerge: z.boolean().optional(),
        deleteBranch: z.boolean().optional(),
      },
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
      description: '清理终态任务的 worktree 与可选分支。',
      inputSchema: {
        taskId: identifier,
        deleteBranch: z.boolean().optional(),
        force: z.boolean().optional(),
      },
    },
    wrap((input) => kernel.cleanupTask({
      taskId: identifier.parse(input.taskId),
      deleteBranch: input.deleteBranch === true,
      force: input.force === true,
    }, caller)),
  );

  // ---------------- Legacy 5 Aliases (compatibility window for nexus-devflow) ----------------
  server.registerTool(
    'execution_capabilities',
    {
      description: '[Legacy alias] 查询已安装且支持执行任务的引擎与模型。',
      inputSchema: { provider: z.string().min(1).max(50).optional() },
    },
    wrap(async (input) => {
      const caps = await kernel.getCapabilities(typeof input.provider === 'string' ? input.provider : undefined);
      return {
        providers: caps
          .filter((entry) => entry.installed && entry.supportsTaskExecution)
          .map(({ provider, models }) => ({ provider, models })),
      };
    }),
  );

  server.registerTool(
    'execution_start',
    {
      description: '[Legacy alias] 异步启动执行任务（原地模式、无回投、立即返回 sessionId）。',
      inputSchema: legacyLaunchSchema.shape,
    },
    wrap((input) => kernel.legacyStart(legacyLaunchSchema.parse(input), caller)),
  );

  server.registerTool(
    'execution_continue',
    {
      description: '[Legacy alias] 按 sessionId 在原会话严格续跑执行任务。',
      inputSchema: legacyContinueSchema.shape,
    },
    wrap((input) => kernel.legacyContinue(legacyContinueSchema.parse(input), caller)),
  );

  server.registerTool(
    'execution_get',
    {
      description: '[Legacy alias] 按 runId 分页读取执行状态与事件。',
      inputSchema: legacyGetSchema.shape,
    },
    wrap((input) => kernel.legacyGet(legacyGetSchema.parse(input), caller)),
  );

  server.registerTool(
    'execution_cancel',
    {
      description: '[Legacy alias] 按 runId 或 requestId 取消执行。',
      inputSchema: legacyCancelSchema.shape,
    },
    wrap((input) => kernel.legacyCancel(legacyCancelSchema.parse(input), caller)),
  );
}

/** Creates the Streamable HTTP MCP router mounted at `/mcp/execution`. */
export function createExecutionMcpRouter(options: {
  externalToken: string | undefined;
  externalRoots: () => string[];
  isSessionBusy: (sessionId: string) => boolean;
  defaultUserId: () => number | null;
  kernel: () => Kernel;
}): express.Router {
  const router = express.Router();
  router.use((req, res, next) => {
    // Only accept direct localhost non-browser requests with no proxy headers.
    const peer = req.socket.remoteAddress;
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(peer ?? '') || req.headers.origin
      || !['localhost', '127.0.0.1', '[::1]'].includes(req.hostname)
      || ['forwarded', 'x-forwarded-for', 'x-forwarded-host', 'cf-connecting-ip'].some((name) => req.headers[name] !== undefined)) {
      res.status(403).json({ error: '执行 MCP 仅接受本机非浏览器请求' });
      return;
    }
    const caller = resolveMcpCaller({
      authorizationHeader: req.headers.authorization,
      externalToken: options.externalToken,
      externalRoots: options.externalRoots(),
      defaultUserId: options.defaultUserId,
    });
    if (!caller || (caller.callerType === 'session' && !options.isSessionBusy(caller.coordinatorSessionId!))) {
      const hasStaticConfig = Boolean(options.externalToken && options.externalToken.length >= 32);
      res.status(hasStaticConfig || req.headers.authorization ? 401 : 503).json({
        error: hasStaticConfig || req.headers.authorization ? '执行 MCP 令牌无效' : '执行 MCP 未启用',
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
      server = new McpServer({ name: 'cloudcli-execution', version: '2.0.0' });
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
      res.json({ providers: await options.kernel().getCapabilities(provider) });
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  router.get('/callbacks', (req, res) => {
    try {
      const status = z.enum(['pending', 'claimed', 'sending', 'delivered', 'reply_failed', 'cancelled', 'needs_review']).optional().parse(req.query.status);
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

  router.post('/:taskId/cancel', async (req, res) => {
    try {
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
      res.json(await options.kernel().cancelTask({ taskId: req.params.taskId, reason }, toUiCaller(req)));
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

  router.post('/:taskId/cleanup', async (req, res) => {
    try {
      const body = z.object({
        deleteBranch: z.boolean().optional(),
        force: z.boolean().optional(),
      }).strict().parse(req.body ?? {});
      res.json(await options.kernel().cleanupTask({ taskId: req.params.taskId, ...body }, toUiCaller(req)));
    } catch (error) {
      sendHttpError(res, error);
    }
  });

  return router;
}

/** Creates the JWT-authenticated settings router mounted at `/api/settings/execution`. */
export function createExecutionSettingsRouter(): express.Router {
  const router = express.Router();
  router.get('/', (_req, res) => {
    res.json(getExecutionSettings());
  });
  router.put('/', (req, res) => {
    try {
      res.json(updateExecutionSettings(req.body));
    } catch (error) {
      sendHttpError(res, error);
    }
  });
  return router;
}
