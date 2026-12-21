import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import { mcpText, serveMcpStdio, type JsonRpcRequest } from '@/shared/mcp-stdio.js';

function createStdioHarness(options: Parameters<typeof serveMcpStdio>[0]) {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: string[] = [];
  let buffer = '';
  output.on('data', (chunk: Buffer) => {
    buffer += chunk.toString('utf8');
    let newlineIndex: number;
    while ((newlineIndex = buffer.indexOf('\n')) !== -1) {
      lines.push(buffer.slice(0, newlineIndex));
      buffer = buffer.slice(newlineIndex + 1);
    }
  });

  serveMcpStdio({ ...options, input, output });

  const send = async (payload: unknown): Promise<void> => {
    input.write(`${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n`);
    await new Promise((resolve) => setImmediate(resolve));
  };

  return { input, output, lines, send };
}

test('forward mode writes JSON-RPC response frames verbatim without double-wrapping', async () => {
  const serverResponse = {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2024-11-05',
      capabilities: { tools: { listChanged: true } },
      serverInfo: { name: 'cloudcli-execution', version: '2.0.0' },
    },
  };
  const harness = createStdioHarness({
    serverName: 'cloudcli-execution',
    forward: async (message: JsonRpcRequest) => {
      if (message.method === 'initialize') return serverResponse;
      if (message.method === 'notifications/initialized') return undefined;
      if (message.method === 'error/frame') {
        return { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } };
      }
      throw new Error('upstream unavailable');
    },
  });

  await harness.send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(harness.lines.length, 1);
  assert.deepEqual(JSON.parse(harness.lines[0]), serverResponse);

  await harness.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(harness.lines.length, 1);

  await harness.send({ jsonrpc: '2.0', id: 2, method: 'error/frame' });
  assert.equal(harness.lines.length, 2);
  assert.deepEqual(JSON.parse(harness.lines[1]), {
    jsonrpc: '2.0',
    id: 2,
    error: { code: -32601, message: 'Method not found' },
  });

  await harness.send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
  assert.equal(harness.lines.length, 3);
  assert.deepEqual(JSON.parse(harness.lines[2]), {
    jsonrpc: '2.0',
    id: 3,
    error: { code: -32000, message: 'upstream unavailable' },
  });
});

test('built-in tool mode still wraps initialize, tools/list metadata, and tools/call results', async () => {
  const harness = createStdioHarness({
    serverName: 'cloudcli-test',
    tools: [{
      name: 'ping',
      title: 'Ping Tool',
      description: 'Ping',
      inputSchema: { type: 'object' },
      annotations: { title: 'Ping Tool', readOnlyHint: true },
    }],
    callTool: async (name) => mcpText(`pong:${name}`),
  });

  await harness.send({ jsonrpc: '2.0', id: 1, method: 'initialize' });
  assert.deepEqual(JSON.parse(harness.lines[0]), {
    jsonrpc: '2.0',
    id: 1,
    result: {
      protocolVersion: '2024-11-05',
      capabilities: { tools: {} },
      serverInfo: { name: 'cloudcli-test', version: '1.0.0' },
    },
  });

  await harness.send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(JSON.parse(harness.lines[1]), {
    jsonrpc: '2.0',
    id: 2,
    result: {
      tools: [{
        name: 'ping',
        title: 'Ping Tool',
        description: 'Ping',
        inputSchema: { type: 'object' },
        annotations: { title: 'Ping Tool', readOnlyHint: true },
      }],
    },
  });

  await harness.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'ping', arguments: {} } });
  assert.deepEqual(JSON.parse(harness.lines[2]), {
    jsonrpc: '2.0',
    id: 3,
    result: { content: [{ type: 'text', text: 'pong:ping' }] },
  });
});
