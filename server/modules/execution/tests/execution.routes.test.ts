import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';

import express from 'express';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';

import type { createExecutionKernel } from '../execution-kernel.service.js';
import { createExecutionMcpRouter } from '../execution.routes.js';

test('MCP requires valid transport token, rejects browser origins, exposes 9 new tools + 5 legacy aliases, and has zero credential parameters', async () => {
  let calls = 0;
  const token = 'test-token-with-at-least-32-characters';
  const kernel = {
    async getCapabilities() {
      calls += 1;
      return [{
        provider: 'zcode',
        installed: true,
        supportsTaskExecution: true,
        supportsCoordinator: true,
        pool: 'light',
        maxConcurrency: 4,
        active: 0,
        queued: 0,
        models: ['test'],
        defaultModel: 'test',
      }];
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
      'execution_cancel',
      'execution_capabilities',
      'execution_continue',
      'execution_get',
      'execution_start',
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
