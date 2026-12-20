import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';

import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import type { createExecutionKernel } from '../execution-kernel.service.js';
import { createExecutionMcpRouter, createExecutionRestRouter } from '../execution.routes.js';

test('MCP requires valid transport token, rejects browser origins, exposes only 9 task tools, and has zero credential parameters', async () => {
  let calls = 0;
  const token = 'test-token-with-at-least-32-characters';
  const kernel = {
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
    const dispatch = tools.find((tool) => tool.name === 'task_dispatch');
    assert.ok(dispatch, 'task_dispatch must be registered');
    // These two sections stop models from refusing the call citing their own sandbox; see docs 7.1.
    assert.ok(dispatch.description?.includes('服务端编排接口'), 'must keep the server-side orchestration section');
    assert.ok(dispatch.description?.includes('与调用方本地的沙箱或文件写权限无关'), 'must keep the caller-sandbox disclaimer');
  } finally {
    await client.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});
