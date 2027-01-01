import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import {
  closeConnection,
  initializeDatabase,
  projectsDb,
  sessionsDb,
  userDb,
} from '@/modules/database/index.js';

import type { createExecutionKernel } from '../execution-kernel.service.js';
import { createExecutionMcpRouter, createExecutionRestRouter } from '../execution.routes.js';
import { updateExecutionSettings } from '../execution-settings.service.js';

test('MCP requires valid transport token, rejects browser origins, exposes only the expected task tools, and has zero credential parameters', async () => {
  let calls = 0;
  const token = 'test-token-with-at-least-32-characters';
  const kernel = {
    acknowledgeResults(results: unknown[]) {
      return { results };
    },
    async getCapabilities() {
      calls += 1;
      return { providers: [{
        provider: 'zcode',
        installed: true,
        supportsTaskExecution: true,
        supportsCoordinator: true,
        maxConcurrency: 4,
        active: 0,
        queued: 0,
        models: ['test'],
        defaultModel: 'test',
      }] };
    },
  } as unknown as ReturnType<typeof createExecutionKernel>;

  const app = express();
  app.use(express.json());
  app.use('/mcp/execution', createExecutionMcpRouter({
    isSessionBusy: () => false,
    externalToken: token,
    externalRoots: () => ['/tmp'],
    defaultUserId: () => 1,
    kernel: () => kernel,
  }));
  app.use('/disabled', createExecutionMcpRouter({
    isSessionBusy: () => false,
    externalToken: undefined,
    externalRoots: () => [],
    defaultUserId: () => 1,
    kernel: () => { throw new Error('must not initialize'); },
  }));

  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = new URL(`http://127.0.0.1:${address.port}/mcp/execution`);
  const client = new Client({ name: 'execution-test', version: '2.0.0' });

  try {
    assert.equal((await fetch(url, { method: 'POST' })).status, 401);
    assert.equal((await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, origin: 'https://evil.example' } })).status, 403);
    assert.equal((await fetch(new URL('/disabled', url), { method: 'POST' })).status, 503);

    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const { tools } = await client.listTools();
    const names = tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      'task_ack',
      'task_batch_seal',
      'task_cancel',
      'task_capabilities',
      'task_cleanup',
      'task_continue',
      'task_dispatch',
      'task_get',
      'task_list',
      'task_merge',
    ]);

    // Ensure no tool schema accepts callerToken / bearer / authorization credentials.
    for (const tool of tools) {
      const schemaKeys = Object.keys((tool.inputSchema as { properties?: Record<string, unknown> })?.properties ?? {});
      assert.equal(schemaKeys.some((key) => /token|secret|auth|bearer/i.test(key)), false, `tool ${tool.name} leaked credential field`);
    }

    const result = await client.callTool({ name: 'task_capabilities', arguments: {} });
    assert.equal(result.isError, undefined);
    assert.equal(calls, 1);
    const ref = { taskId: 'task-a', runId: 'run-a' };
    for (const args of [ref, { results: [ref] }]) {
      const ack = await client.callTool({ name: 'task_ack', arguments: args });
      assert.deepEqual(ack.structuredContent, { results: [ref] });
    }
    for (const args of [{ taskId: ref.taskId }, { results: [] }, { ...ref, results: [ref] }]) {
      assert.equal((await client.callTool({ name: 'task_ack', arguments: args })).isError, true);
    }
  } finally {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

/** Boots one HTTP server around `router` with a fixed JWT user injected. */
async function listenWithUser(router: express.Router): Promise<{ url: (pathname: string) => URL; close: () => Promise<void> }> {
  const app = express();
  app.use(express.json());
  app.use((req: express.Request, _res: express.Response, next: express.NextFunction) => {
    (req as express.Request & { user?: { id: number } }).user = { id: 42 };
    next();
  });
  app.use('/api/executions', router);
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const base = `http://127.0.0.1:${address.port}/api/executions`;
  return {
    url: (pathname: string) => new URL(base + pathname),
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test('POST /api/executions/:taskId/cancel validates input strictly and passes valid bodies through to the kernel', async () => {
  const cancelCalls: Array<Record<string, unknown>> = [];
  const kernel = {
    async cancelTask(input: Record<string, unknown>) {
      cancelCalls.push(input);
      return { taskId: input.taskId, state: 'cancelled', stopConfirmed: true };
    },
  } as unknown as ReturnType<typeof createExecutionKernel>;
  const listener = await listenWithUser(createExecutionRestRouter({ kernel: () => kernel }));
  try {
    for (const [label, body] of [
      ['confirmStopped 不是布尔', { confirmStopped: 'yes' }],
      ['confirmStopped 是数字', { confirmStopped: 1 }],
      ['reason 不是字符串', { reason: 123 }],
      ['reason 超过 500 字', { reason: 'x'.repeat(501) }],
      ['带未知字段', { other: 1 }],
    ] as const) {
      const response = await fetch(listener.url('/task-1/cancel'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 400, `${label} must be rejected`);
      const payload = await response.json() as { code?: string };
      assert.equal(payload.code, 'VALIDATION_ERROR', `${label} must report VALIDATION_ERROR`);
    }
    assert.equal(cancelCalls.length, 0, 'rejected bodies must not reach the kernel');

    for (const body of [{}, { confirmStopped: true }, { reason: 'x' }] as const) {
      const response = await fetch(listener.url('/task-1/cancel'), {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 200);
      await response.json();
    }
    assert.equal(cancelCalls.length, 3);
    assert.deepEqual(cancelCalls[0], { taskId: 'task-1' });
    assert.equal('reason' in cancelCalls[0], false);
    assert.equal('confirmStopped' in cancelCalls[0], false);
    assert.deepEqual(cancelCalls[1], { taskId: 'task-1', confirmStopped: true });
    assert.deepEqual(cancelCalls[2], { taskId: 'task-1', reason: 'x' });
  } finally {
    await listener.close();
  }
});

test('task_dispatch keeps the server-side orchestration description sections', async () => {
  const token = 'test-token-with-at-least-32-characters';
  const kernel = {} as ReturnType<typeof createExecutionKernel>;
  const app = express();
  app.use(express.json());
  app.use('/mcp/execution', createExecutionMcpRouter({
    isSessionBusy: () => false,
    externalToken: token,
    externalRoots: () => ['/tmp'],
    defaultUserId: () => 1,
    kernel: () => kernel,
  }));
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = new URL(`http://127.0.0.1:${address.port}/mcp/execution`);
  const client = new Client({ name: 'execution-desc-test', version: '2.0.0' });
  try {
    await client.connect(new StreamableHTTPClientTransport(url, { requestInit: { headers: { Authorization: `Bearer ${token}` } } }));
    const { tools } = await client.listTools();
    const instructions = client.getInstructions();
    assert.ok(instructions?.includes('自动回投结果通知'), 'MCP server instructions must describe automatic terminal callbacks');
    assert.ok(instructions?.includes('结束当前回合等待回投'), 'MCP server instructions must guide coordinator to finish the turn and wait');

    const dispatch = tools.find((tool) => tool.name === 'task_dispatch');
    assert.ok(dispatch, 'task_dispatch must be registered');
    // These two sections stop models from refusing the call citing their own sandbox; see docs 7.1.
    assert.ok(dispatch.description?.includes('服务端编排接口'), 'must keep the server-side orchestration section');
    assert.ok(dispatch.description?.includes('与调用方本地的沙箱或文件写权限无关'), 'must keep the caller-sandbox disclaimer');
    assert.ok(dispatch.description?.includes('自动回投结果通知'), 'task_dispatch must describe automatic terminal callbacks');
    const notifyModeSchema = (dispatch.inputSchema.properties as Record<string, { description?: string }> | undefined)?.notifyMode;
    assert.ok(notifyModeSchema?.description?.includes('单发默认 each'), 'notifyMode schema must document default callback modes');
    assert.ok(notifyModeSchema?.description?.includes('批量默认 batch'), 'notifyMode schema must document batch default');

    const cont = tools.find((tool) => tool.name === 'task_continue');
    assert.ok(cont?.description?.includes('自动回投新一轮结果'), 'task_continue must describe automatic callback on completion');
  } finally {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test('MCP router logs structured rejection reasons for 403/401/503 and session_not_busy without leaking tokens', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'exec-routes-log-'));
  process.env.DATABASE_PATH = path.join(root, 'auth.db');
  writeFileSync(process.env.DATABASE_PATH, '', { flag: 'wx' });
  initializeDatabase();

  const managedToken = 'managed-secret-token-0123456789abcdef';
  const externalToken = 'external-secret-token-0123456789abcdef';
  const warnings: unknown[][] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => { warnings.push(args); };

  const app = express();
  app.use(express.json());
  app.use('/mcp/execution', createExecutionMcpRouter({
    isSessionBusy: () => false,
    externalToken,
    managedToken: () => managedToken,
    externalRoots: () => ['/tmp'],
    defaultUserId: () => 1,
    kernel: () => ({}) as ReturnType<typeof createExecutionKernel>,
  }));
  app.use('/disabled', createExecutionMcpRouter({
    isSessionBusy: () => false,
    externalToken: undefined,
    managedToken: () => undefined,
    externalRoots: () => [],
    defaultUserId: () => 1,
    kernel: () => ({}) as ReturnType<typeof createExecutionKernel>,
  }));
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  const url = new URL(`http://127.0.0.1:${address.port}/mcp/execution`);

  try {
    const user = userDb.createUser('routes-log-tester', 'hash');
    assert.ok(user.id);
    const repoDir = path.join(root, 'repo');
    projectsDb.createProjectPath(repoDir, 'Log Repo');
    sessionsDb.createAppSession('coord-idle-session-9999', 'antigravity', repoDir, 'Idle Coord');
    sessionsDb.setSessionPermissionMode('coord-idle-session-9999', 'bypassPermissions');
    updateExecutionSettings({ enabled: true });

    // 403 origin rejected
    assert.equal((await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${externalToken}`, origin: 'https://evil.example' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    })).status, 403);

    // 401 caller_not_resolved (bad token)
    assert.equal((await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong-token-value' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'initialize' }),
    })).status, 401);

    // 401 session_not_busy (valid managed token + valid session, but session is idle)
    assert.equal((await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${managedToken}`,
        'x-cloudcli-execution-session': 'coord-idle-session-9999',
      },
      body: JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call' }),
    })).status, 401);

    // 503 disabled
    assert.equal((await fetch(new URL('/disabled', url), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/list' }),
    })).status, 503);

    assert.equal(warnings.length, 4);
    const logs = warnings.map((args) => JSON.stringify(args));
    assert.ok(logs[0].includes('origin_or_peer_forbidden'));
    assert.ok(logs[0].includes('tools/list'));
    assert.ok(logs[1].includes('caller_not_resolved'));
    assert.ok(logs[1].includes('initialize'));
    assert.ok(logs[2].includes('session_not_busy'));
    assert.ok(logs[2].includes('coord-idle-s'));
    assert.ok(logs[2].includes('tools/call'));
    assert.ok(logs[3].includes('503'));
    for (const line of logs) {
      assert.equal(line.includes(managedToken), false);
      assert.equal(line.includes(externalToken), false);
      assert.equal(line.includes('wrong-token-value'), false);
    }
  } finally {
    console.warn = originalWarn;
    await new Promise<void>((resolve) => server.close(() => resolve()));
    closeConnection();
    delete process.env.DATABASE_PATH;
    rmSync(root, { recursive: true, force: true });
  }
});

test('unclassified errors collapse to a generic 500 body; the raw message stays in the server log', async () => {
  const originalError = console.error;
  const errors: unknown[][] = [];
  console.error = (...args: unknown[]) => { errors.push(args); };
  const app = express();
  app.use(express.json());
  app.use('/api/executions', createExecutionRestRouter({
    kernel: () => {
      throw new Error('EACCES: permission denied, open /Users/someone/secret/state.json');
    },
  }));
  const server = createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address !== 'string');
  try {
    const response = await fetch(new URL(`http://127.0.0.1:${address.port}/api/executions/capabilities`));
    assert.equal(response.status, 500);
    const payload = await response.json() as { error?: string; code?: string };
    assert.equal(payload.code, 'EXECUTION_INTERNAL_ERROR');
    assert.equal(payload.error, '执行操作失败');
    const body = JSON.stringify(payload);
    assert.equal(body.includes('EACCES'), false);
    assert.equal(body.includes('secret'), false);
    // The unfiltered message still reaches the server log for diagnosis.
    const logged = errors.map((args) => args.map((item) => item instanceof Error ? item.message : String(item)).join(' ')).join('\n');
    assert.ok(logged.includes('EACCES'));
  } finally {
    console.error = originalError;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
