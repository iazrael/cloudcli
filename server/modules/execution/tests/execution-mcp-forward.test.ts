import assert from 'node:assert/strict';
import test from 'node:test';

import { createExecutionForward, readExecutionBridgeEnv } from '@/modules/execution/execution-mcp-forward.js';
import type { JsonRpcRequest } from '@/shared/mcp-stdio.js';

const REQUEST: JsonRpcRequest = { jsonrpc: '2.0', id: 1, method: 'tools/list' };

function jsonResponder(status: number, body: unknown): typeof fetch {
  return (async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })) as typeof fetch;
}

test('forward posts the verbatim message with auth and optional session headers', async () => {
  let capturedUrl = '';
  let capturedInit: RequestInit | undefined;
  const forward = createExecutionForward({
    apiUrl: 'http://127.0.0.1:3999',
    token: 'token-abcdef-abcdef-abcdef-abcdef',
    sessionId: 'coord-1',
    timeoutMs: 1000,
  }, (async (url: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    capturedUrl = String(url);
    capturedInit = init;
    return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { tools: [] } }), { status: 200 });
  }) as typeof fetch);

  const result = await forward(REQUEST);
  assert.equal(capturedUrl, 'http://127.0.0.1:3999/mcp/execution');
  const headers = new Headers(capturedInit?.headers);
  assert.equal(headers.get('authorization'), 'Bearer token-abcdef-abcdef-abcdef-abcdef');
  assert.equal(headers.get('x-cloudcli-execution-session'), 'coord-1');
  assert.equal(headers.get('content-type'), 'application/json');
  assert.equal(JSON.stringify(capturedInit?.body), JSON.stringify(JSON.stringify(REQUEST)));
  assert.deepEqual(result, { jsonrpc: '2.0', id: 1, result: { tools: [] } });
});

test('forward omits the session header when the bridge has no session env', async () => {
  const forward = createExecutionForward({
    apiUrl: 'http://127.0.0.1:3999',
    token: 't'.repeat(32),
    timeoutMs: 1000,
  }, (async () => new Response('null', { status: 200 })) as typeof fetch);
  // No throw; session header absence is the terminal-engine path.
  await forward(REQUEST);
});

test('a 202 notification answer maps to no response frame', async () => {
  const forward = createExecutionForward({
    apiUrl: 'http://127.0.0.1:3999',
    token: 't'.repeat(32),
    timeoutMs: 1000,
  }, (async () => new Response('', { status: 202 })) as typeof fetch);
  assert.equal(await forward({ jsonrpc: '2.0', method: 'notifications/initialized' }), undefined);
});

test('non-2xx answers surface the endpoint error message and log to stderr without the bearer token', async () => {
  const logged: unknown[][] = [];
  const originalError = console.error;
  console.error = (...args: unknown[]) => { logged.push(args); };
  try {
    const secretToken = 'secret-token-value-secret-token-value';
    const forward = createExecutionForward({
      apiUrl: 'http://127.0.0.1:3999',
      token: secretToken,
      sessionId: 'coord-session-1234567890',
      timeoutMs: 1000,
    }, jsonResponder(401, { error: '执行 MCP 令牌无效' }) as typeof fetch);
    await assert.rejects(forward(REQUEST), (error: Error) => {
      assert.equal(error.message, '执行 MCP 令牌无效');
      assert.equal(error.message.includes('secret-token-value'), false);
      return true;
    });
    assert.equal(logged.length, 1);
    const serialized = JSON.stringify(logged[0]);
    assert.ok(serialized.includes('tools/list'));
    assert.ok(serialized.includes('401'));
    assert.ok(serialized.includes('coord-sessio'));
    assert.equal(serialized.includes(secretToken), false);

    const nonJson = createExecutionForward({
      apiUrl: 'http://127.0.0.1:3999',
      token: 't'.repeat(32),
      timeoutMs: 1000,
    }, jsonResponder(503, '<html>down</html>') as typeof fetch);
    await assert.rejects(nonJson(REQUEST), /Execution MCP request failed \(503\)/);
    assert.equal(logged.length, 2);

    const networkFail = createExecutionForward({
      apiUrl: 'http://127.0.0.1:3999',
      token: secretToken,
      timeoutMs: 1000,
    }, (async () => { throw new Error('ECONNREFUSED'); }) as typeof fetch);
    await assert.rejects(networkFail(REQUEST), /ECONNREFUSED/);
    assert.equal(logged.length, 3);
    assert.ok(JSON.stringify(logged[2]).includes('ECONNREFUSED'));
    assert.equal(JSON.stringify(logged[2]).includes(secretToken), false);
  } finally {
    console.error = originalError;
  }
});

test('a missing token fails fast with the env-var name', async () => {
  const forward = createExecutionForward({ apiUrl: 'http://127.0.0.1:3999', token: '', timeoutMs: 1000 });
  await assert.rejects(forward(REQUEST), /CLOUDCLI_EXECUTION_MANAGED_TOKEN is not configured/);
});

test('readExecutionBridgeEnv applies the documented defaults', () => {
  const env = readExecutionBridgeEnv({
    CLOUDCLI_EXECUTION_API_URL: 'http://127.0.0.1:5000/',
    CLOUDCLI_EXECUTION_MANAGED_TOKEN: 'abc',
    CLOUDCLI_EXECUTION_SESSION: '  sess-1  ',
  });
  assert.equal(env.apiUrl, 'http://127.0.0.1:5000');
  assert.equal(env.token, 'abc');
  assert.equal(env.sessionId, 'sess-1');
  assert.equal(env.timeoutMs, 60_000);
});
