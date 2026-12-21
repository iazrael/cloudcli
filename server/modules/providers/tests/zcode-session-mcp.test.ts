/**
 * ZCode session MCP payload unit tests
 *
 * Pure-fixture tests for the session `mcpServers` builder: the exported
 * buildZCodeSessionMcpPayload covers the merge rules (configured servers
 * preserved, extras appended, same-name extras override, bridge identity
 * stamped), and the runtime's read path is mocked to prove the
 * degrade-to-undefined behavior when the configured list cannot be read.
 * No engine subprocess and no real config files are involved.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { AnyRecord, ProviderMcpServer } from '@/shared/types.js';

import { ZCodeMcpProvider } from '../list/zcode/zcode-mcp.provider.js';
import {
  buildZCodeSessionMcpPayload,
  ZCodeRuntimeProvider,
  type ZCodeSessionExtraMcpServer,
} from '../list/zcode/zcode-runtime.provider.js';

// Mirrors ZCodeMcpProvider.normalizeServerConfig, which hardcodes the
// provider tag and never returns an env-less entry shape.
const stdioServer = (overrides: Partial<ProviderMcpServer> = {}): ProviderMcpServer => ({
  provider: 'zcode',
  name: 'fs-tools',
  scope: 'user',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', 'fs-mcp'],
  env: { FOO: 'bar' },
  ...overrides,
});

const httpServer = (overrides: Partial<ProviderMcpServer> = {}): ProviderMcpServer => ({
  provider: 'zcode',
  name: 'context7',
  scope: 'user',
  transport: 'http',
  url: 'https://mcp.context7.invalid/mcp',
  headers: { 'X-Key': 'k1' },
  ...overrides,
});

test('returns undefined when neither the bridge entry nor extras are requested', () => {
  assert.equal(buildZCodeSessionMcpPayload('app-1', [stdioServer()], []), undefined);
  assert.equal(buildZCodeSessionMcpPayload(null, [], []), undefined);
});

test('appends extras while keeping the configured servers when the bridge is absent', () => {
  const existing = [
    httpServer(),
    stdioServer({ scope: 'project' }),
  ];
  const extras: ZCodeSessionExtraMcpServer[] = [
    { type: 'stdio', name: 'cloudcli-bot', command: 'node', args: ['bot.js'], cwd: '/w', env: { TOKEN: 't' }, alwaysLoad: true },
    { type: 'http', name: 'search', url: 'https://search.invalid/mcp' },
  ];

  const payload = buildZCodeSessionMcpPayload('app-1', existing, extras);
  assert.ok(payload, 'extras require a payload');
  assert.equal(payload.length, 4);

  // The configured servers survive in the engine's wire format: env/headers
  // become {name, value} arrays and the project scope maps to 'workspace'.
  const context7 = payload.find((entry) => entry.name === 'context7');
  assert.deepEqual(context7, {
    name: 'context7',
    scope: 'user',
    type: 'http',
    url: 'https://mcp.context7.invalid/mcp',
    headers: [{ name: 'X-Key', value: 'k1' }],
  });
  const fsTools = payload.find((entry) => entry.name === 'fs-tools');
  assert.deepEqual(fsTools, {
    name: 'fs-tools',
    scope: 'workspace',
    command: 'npx',
    args: ['-y', 'fs-mcp'],
    env: [{ name: 'FOO', value: 'bar' }],
  });

  // The stdio extra carries no type field, `scope: 'user'` (so ZCode does not
  // quarantine host-injected servers as untrusted workspace MCPs), required
  // args/env arrays, the session isolation default, and optional alwaysLoad.
  const bot = payload.find((entry) => entry.name === 'cloudcli-bot');
  assert.ok(bot, 'the stdio extra must be appended');
  assert.equal('type' in bot, false, 'stdio entries must not carry a type field');
  assert.deepEqual(bot, {
    name: 'cloudcli-bot',
    scope: 'user',
    command: 'node',
    args: ['bot.js'],
    cwd: '/w',
    env: [{ name: 'TOKEN', value: 't' }],
    isolation: 'session',
    alwaysLoad: true,
  });

  // The http extra keeps type: 'http', scope: 'user', and defaults an omitted
  // headers record to the required (empty) array.
  const search = payload.find((entry) => entry.name === 'search');
  assert.deepEqual(search, {
    name: 'search',
    scope: 'user',
    type: 'http',
    url: 'https://search.invalid/mcp',
    headers: [],
    isolation: 'session',
  });
});

test('keeps the bridge and the extras together and lets same-name extras override', () => {
  const existing = [
    stdioServer({ name: 'cloudcli-execution', command: 'node', args: ['exec.js'], env: { LEGACY: 'x' } }),
    stdioServer({ name: 'shared', command: 'old-cmd', args: ['a'] }),
  ];
  const extras: ZCodeSessionExtraMcpServer[] = [
    { type: 'stdio', name: 'shared', command: 'new-cmd', args: ['b'] },
  ];

  const payload = buildZCodeSessionMcpPayload('app-1', existing, extras);
  assert.ok(payload);
  assert.equal(payload.length, 2, 'nothing may be lost and the override must not duplicate');

  const bridge = payload.find((entry) => entry.name === 'cloudcli-execution');
  assert.ok(bridge, 'the bridge entry must survive the merge');
  assert.deepEqual(bridge.env, [
    { name: 'LEGACY', value: 'x' },
    { name: 'CLOUDCLI_EXECUTION_SESSION', value: 'app-1' },
  ]);

  // The configured 'shared' entry is replaced wholesale by the extra one.
  const shared = payload.find((entry) => entry.name === 'shared');
  assert.deepEqual(shared, {
    name: 'shared',
    scope: 'user',
    command: 'new-cmd',
    args: ['b'],
    env: [],
    isolation: 'session',
  });
});

test('re-stamps the bridge session identity when an extra overrides the bridge entry', () => {
  const existing = [
    stdioServer({ name: 'cloudcli-execution', command: 'node', args: ['exec.js'] }),
  ];
  const extras: ZCodeSessionExtraMcpServer[] = [
    { type: 'stdio', name: 'cloudcli-execution', command: 'override', args: [] },
  ];

  const payload = buildZCodeSessionMcpPayload('app-1', existing, extras);
  assert.ok(payload);
  const bridge = payload.find((entry) => entry.name === 'cloudcli-execution');
  assert.ok(bridge);
  assert.equal(bridge.command, 'override', 'the extra definition wins');
  assert.deepEqual(bridge.env, [{ name: 'CLOUDCLI_EXECUTION_SESSION', value: 'app-1' }],
    'the override must not drop the stamped session identity');
});

test('degrades to undefined when reading the configured MCP list fails', async (t) => {
  t.mock.method(ZCodeMcpProvider.prototype, 'listServers', async () => {
    throw new Error('config read failed');
  });
  const runtime = new ZCodeRuntimeProvider();
  const buildSessionMcpServers = (runtime as unknown as {
    buildSessionMcpServers(
      appSessionId: string | null,
      workspacePath: string,
      extraServers?: ZCodeSessionExtraMcpServer[],
    ): Promise<AnyRecord[] | undefined>;
  }).buildSessionMcpServers.bind(runtime);

  // Without extras there is nothing session-specific to send; the engine's
  // default configuration applies.
  assert.equal(await buildSessionMcpServers('app-1', '/tmp/any-workspace'), undefined);
  // With extras too: sending an extras-only replacement list would drop the
  // user's configured servers for the session, so omit the param entirely.
  assert.equal(
    await buildSessionMcpServers('app-1', '/tmp/any-workspace', [
      { type: 'stdio', name: 'cloudcli-bot', command: 'node', args: ['bot.js'] },
    ]),
    undefined,
  );
});
