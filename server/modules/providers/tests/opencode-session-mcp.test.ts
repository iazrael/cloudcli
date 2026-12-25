import assert from 'node:assert/strict';
import test from 'node:test';

import {
  OpenCodeApiError,
  type OpenCodeApiClient,
  type OpenCodeMcpServerConfig,
} from '@/modules/providers/list/opencode/opencode-api.client.js';
import {
  OpenCodeSessionMcpManager,
  buildOpenCodeSessionMcpServers,
  describeMissingBotSupport,
  resolveOpenCodeSessionMcpRules,
  toSessionMcpToolName,
} from '@/modules/providers/list/opencode/opencode-session-mcp.js';
import { toClientToolName } from '@/modules/providers/list/opencode/opencode-subagent.js';
import type { ProviderMcpServer, SessionDynamicMcpServer } from '@/shared/types.js';

const botServer = (token = 'token-a'): SessionDynamicMcpServer => ({
  type: 'stdio',
  name: 'cloudcli-bot',
  command: 'node',
  args: ['bots-mcp.js'],
  env: { CLOUDCLI_BOT_MCP_TOKEN: token },
});

const executionBridge: ProviderMcpServer = {
  provider: 'opencode',
  name: 'cloudcli-execution',
  scope: 'user',
  transport: 'stdio',
  command: 'node',
  args: ['execution-mcp.js'],
  env: { CLOUDCLI_EXECUTION_MANAGED_TOKEN: 'managed' },
};

/** The service's MCP registry: records every write and answers with settable states. */
const createFakeClient = () => {
  const calls: Array<['put' | 'delete', string, string]> = [];
  const configs = new Map<string, OpenCodeMcpServerConfig>();
  const statuses = new Map<string, string>();
  let initialStatus = 'connected';
  const client = {
    putMcpServer: async (directory: string, name: string, config: OpenCodeMcpServerConfig) => {
      calls.push(['put', directory, name]);
      configs.set(name, config);
      statuses.set(name, initialStatus);
    },
    removeMcpServer: async (directory: string, name: string) => {
      calls.push(['delete', directory, name]);
      configs.delete(name);
      statuses.delete(name);
    },
    listMcpServers: async () => [...statuses].map(([name, status]) => ({ name, status })),
  } as unknown as OpenCodeApiClient;
  return { client, calls, configs, statuses, startAs: (status: string) => { initialStatus = status; } };
};

test('every session hides all per-session servers and only its owner sees them again', () => {
  const plain = resolveOpenCodeSessionMcpRules('app-plain', []);
  // The shared execution bridge carries no session identity, so it stays hidden
  // even from a session that has no copy of its own.
  assert.deepEqual(plain, [
    { action: 'ccs-*', resource: '*', effect: 'deny' },
    { action: 'cloudcli-execution_*', resource: '*', effect: 'deny' },
  ]);

  const first = resolveOpenCodeSessionMcpRules('app-1', [botServer()]);
  const second = resolveOpenCodeSessionMcpRules('app-2', [botServer()]);
  // The engine applies the last matching rule, so the allow has to come last.
  assert.deepEqual(first.map((rule) => rule.effect), ['deny', 'deny', 'allow']);
  assert.match(first[2].action, /^ccs-[0-9a-f]{10}-\*$/);
  assert.notEqual(first[2].action, second[2].action);
});

test('the execution bridge is bound to the session and replaces the shared one', () => {
  const servers = buildOpenCodeSessionMcpServers('app-1', [botServer()], [executionBridge]);
  assert.deepEqual(servers.map((server) => server.name), ['cloudcli-bot', 'cloudcli-execution']);
  const bridge = servers[1];
  assert.ok(bridge.type === 'stdio');
  assert.deepEqual(bridge.env, { CLOUDCLI_EXECUTION_MANAGED_TOKEN: 'managed', CLOUDCLI_EXECUTION_SESSION: 'app-1' });

  assert.deepEqual(buildOpenCodeSessionMcpServers('app-1', [], []), [], 'orchestration is off: nothing to bind');
});

test('a per-session tool is shown under its plain MCP name', () => {
  assert.equal(toSessionMcpToolName('ccs-0123456789-cloudcli-bot_bot_state_get'), 'mcp__cloudcli-bot__bot_state_get');
  assert.equal(toClientToolName('ccs-0123456789-cloudcli-execution_task_run'), 'mcp__cloudcli-execution__task_run');
  assert.equal(toClientToolName('ccs-tools_search'), 'ccs-tools_search', 'a server the user named alike is left alone');
  assert.equal(toClientToolName('shell'), 'shell');
});

test('servers are registered once, replaced when their credentials change and restored when the service lost them', async () => {
  const fake = createFakeClient();
  const manager = new OpenCodeSessionMcpManager({ isSessionBusy: () => false });

  await manager.apply(fake.client, 'app-1', '/p', [botServer()]);
  await manager.apply(fake.client, 'app-1', '/p', [botServer()]);
  assert.equal(fake.calls.length, 1, 'an unchanged server keeps its process');
  const name = fake.calls[0][2];
  assert.deepEqual(fake.configs.get(name), {
    type: 'local',
    command: ['node', 'bots-mcp.js'],
    environment: { CLOUDCLI_BOT_MCP_TOKEN: 'token-a' },
    codemode: false,
  });

  await manager.apply(fake.client, 'app-1', '/p', [botServer('token-b')]);
  assert.equal(fake.calls.length, 2);

  fake.statuses.set(name, 'failed');
  await manager.apply(fake.client, 'app-1', '/p', [botServer('token-b')]);
  assert.equal(fake.calls.length, 3, 'a failed server is started again');

  fake.statuses.delete(name);
  await manager.apply(fake.client, 'app-1', '/p', [botServer('token-b')]);
  assert.equal(fake.calls.length, 4, 'a server the service dropped is registered again');

  await manager.apply(fake.client, 'app-1', '/other', [botServer('token-b')]);
  assert.deepEqual(fake.calls.slice(4), [['delete', '/p', name], ['put', '/other', name]]);

  await manager.apply(fake.client, 'app-1', '/other', []);
  assert.deepEqual(fake.calls.at(-1), ['delete', '/other', name], 'a session that lost its Bot loses the server');
  manager.reset();
});

test('a turn waits for a connecting server and goes on without one that never connects', async () => {
  const fake = createFakeClient();
  fake.startAs('pending');
  const manager = new OpenCodeSessionMcpManager({ isSessionBusy: () => false, readyTimeoutMs: 150 });

  let ready = false;
  const connecting = manager.apply(fake.client, 'app-1', '/p', [botServer()]).then(() => { ready = true; });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(ready, false, 'the prompt must not outrun the tools');
  fake.statuses.set(fake.calls[0][2], 'connected');
  await connecting;

  await manager.apply(fake.client, 'app-2', '/p', [botServer()]);
  assert.equal(fake.statuses.get(fake.calls[1][2]), 'pending', 'the wait ended at its limit');
  manager.reset();
});

test('a turn fails without a server it needs, and the next one starts it again', async () => {
  const fake = createFakeClient();
  const manager = new OpenCodeSessionMcpManager({ isSessionBusy: () => false, requiredReadyTimeoutMs: 150 });
  const apply = () => manager.apply(fake.client, 'app-1', '/p', [botServer()], ['cloudcli-bot']);

  fake.startAs('failed');
  await assert.rejects(apply(), /cloudcli-bot: failed.*not sent/);
  fake.startAs('pending');
  await assert.rejects(apply(), /cloudcli-bot: pending/);
  fake.statuses.clear();
  const listMcpServers = fake.client.listMcpServers;
  fake.client.listMcpServers = async () => [];
  await assert.rejects(apply(), /cloudcli-bot: no state reported/);

  // The service lost the server; registering it again connects it.
  fake.client.listMcpServers = listMcpServers;
  fake.statuses.clear();
  fake.startAs('connected');
  await apply();
  assert.equal(fake.statuses.size, 1);
  manager.reset();
});

test('a server the turn can do without does not take a needed one down', async () => {
  const fake = createFakeClient();
  const manager = new OpenCodeSessionMcpManager({ isSessionBusy: () => false });
  const servers = buildOpenCodeSessionMcpServers('app-1', [botServer()], [executionBridge]);
  const putMcpServer = fake.client.putMcpServer;
  let refused = 'cloudcli-execution';
  fake.client.putMcpServer = async (directory, name, config) => {
    if (name.endsWith(refused)) {
      throw new Error('refused');
    }
    await putMcpServer(directory, name, config);
  };

  await manager.apply(fake.client, 'app-1', '/p', servers, ['cloudcli-bot']);
  assert.deepEqual([...fake.configs.keys()].map((name) => name.slice(15)), ['cloudcli-bot']);

  refused = 'cloudcli-bot';
  await assert.rejects(manager.apply(fake.client, 'app-2', '/p', servers, ['cloudcli-bot']), /refused/);
  manager.reset();
});

test('an idle session gives its servers back, a busy one keeps them', async () => {
  const fake = createFakeClient();
  let busy = true;
  const manager = new OpenCodeSessionMcpManager({ isSessionBusy: () => busy, idleMs: 20 });
  // The manager's own timers do not keep the process alive.
  const keepAlive = setInterval(() => {}, 1_000);
  try {
    await manager.apply(fake.client, 'app-1', '/p', [botServer()]);
    manager.release('app-1');
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(fake.calls.length, 1, 'a background agent still uses the tools');

    busy = false;
    await new Promise((resolve) => setTimeout(resolve, 70));
    assert.equal(fake.calls.at(-1)?.[0], 'delete');

    await manager.apply(fake.client, 'app-1', '/p', [botServer()]);
    assert.equal(fake.calls.at(-1)?.[0], 'put', 'the next message registers them again');
    manager.release('app-1', { immediately: true });
    await manager.apply(fake.client, 'app-1', '/p', [botServer()]);
    assert.deepEqual(fake.calls.slice(-2).map(([kind]) => kind), ['delete', 'put'], 'a new turn waits for the cleanup');
  } finally {
    clearInterval(keepAlive);
    manager.reset();
  }
});

test('only an endpoint the engine does not have asks for an update', () => {
  const missing = new OpenCodeApiError('PUT', '/api/experimental/mcp/x', 404, '');
  assert.match(describeMissingBotSupport(missing) ?? '', /opencode upgrade/);
  const noSession = new OpenCodeApiError('PUT', '/x', 404, { _tag: 'SessionNotFoundError', message: 'gone' });
  assert.equal(describeMissingBotSupport(noSession), null);
  assert.equal(describeMissingBotSupport(new Error('socket hang up')), null);
});
