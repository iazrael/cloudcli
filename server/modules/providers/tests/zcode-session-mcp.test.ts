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

import type {
  AnyRecord,
  NormalizedMessage,
  ProviderMcpServer,
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
} from '@/shared/types.js';

import { ZCodeMcpProvider } from '../list/zcode/zcode-mcp.provider.js';
import {
  protocolClient,
  type SessionEventListener,
} from '../list/zcode/zcode-protocol.client.js';
import {
  buildZCodeSessionMcpPayload,
  idleSessions,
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

function createRuntimeHarness(options: {
  sessionId: string;
  onContextComposition?: (
    params: Record<string, unknown>,
    timeout: number | undefined,
  ) => Promise<unknown>;
}) {
  const calls: Array<{ method: string; params: Record<string, unknown>; timeout: number | undefined }> = [];
  const listeners = new Map<string, Set<SessionEventListener>>();

  const addListener = (sessionId: string, listener: SessionEventListener) => {
    const bucket = listeners.get(sessionId) ?? new Set<SessionEventListener>();
    bucket.add(listener);
    listeners.set(sessionId, bucket);
  };
  const removeListener = (sessionId: string, listener: SessionEventListener) => {
    listeners.get(sessionId)?.delete(listener);
  };

  const sendRequest = async (
    method: string,
    params: Record<string, unknown> = {},
    timeout?: number,
  ): Promise<unknown> => {
    calls.push({ method, params, timeout });
    if (method === 'session/create') {
      return { sessionId: options.sessionId };
    }
    if (method === 'v4/conversation/contextComposition' && options.onContextComposition) {
      return options.onContextComposition(params, timeout);
    }
    if (method === 'session/send') {
      setImmediate(() => {
        for (const listener of listeners.get(options.sessionId) ?? []) {
          listener({
            method: 'session/event',
            params: {
              sessionId: options.sessionId,
              type: 'turn_complete',
              payload: { usage: { inputTokens: 2, outputTokens: 3 } },
            },
          });
        }
      });
      return {};
    }
    if (method === 'v4/command') {
      return { status: params.type === 'stop' ? 'noop' : 'accepted' };
    }
    return {};
  };

  const messages: NormalizedMessage[] = [];
  const writer: ProviderRuntimeWriter = {
    userId: null,
    send: (data: unknown) => messages.push(data as NormalizedMessage),
    setSessionId: () => undefined,
  };

  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => ({ OPTIONS: [], DEFAULT: '' }),
    normalizeMessage: (raw, sessionId) => {
      const record = raw as { type?: string };
      if (record.type === 'turn_complete') {
        return [{
          id: 'msg-complete',
          sessionId: sessionId ?? options.sessionId,
          provider: 'zcode',
          kind: 'complete',
          content: '',
          timestamp: new Date().toISOString(),
        }];
      }
      return [];
    },
    isProviderInstalled: async () => true,
  };

  return { calls, addListener, removeListener, sendRequest, writer, context };
}

test('waits for v4/conversation/contextComposition between session/create and session/send when sessionMcpServers is injected', async (t) => {
  t.mock.method(ZCodeMcpProvider.prototype, 'listServers', async () => ({
    user: [],
    project: [],
  }));

  let resolveComposition!: () => void;
  let compositionEntered = false;
  const compositionGate = new Promise<void>((resolve) => {
    resolveComposition = resolve;
  });

  const harness = createRuntimeHarness({
    sessionId: 'zcode-bot-mcp-ready',
    onContextComposition: async () => {
      compositionEntered = true;
      await compositionGate;
      return { composition: null };
    },
  });

  t.mock.method(protocolClient, 'addSessionListener', harness.addListener);
  t.mock.method(protocolClient, 'removeSessionListener', harness.removeListener);
  t.mock.method(protocolClient, 'sendRequest', harness.sendRequest as typeof protocolClient.sendRequest);

  const runtime = new ZCodeRuntimeProvider();
  const runPromise = runtime.run(
    'check bot memory tools',
    {
      sessionId: 'app-bot-mcp-1',
      cwd: '/tmp/bot-workspace',
      projectPath: '/tmp/bot-workspace',
      suppressNotifications: true,
      sessionMcpServers: [
        {
          type: 'stdio',
          name: 'cloudcli-bot',
          command: 'node',
          args: ['bots-mcp.js'],
          env: { CLOUDCLI_BOT_MCP_TOKEN: 'tok-1' },
          isolation: 'session',
          alwaysLoad: true,
        },
      ],
    },
    harness.writer,
    harness.context,
  );

  // Give the event loop a tick so setup reaches v4/conversation/contextComposition.
  await new Promise((resolve) => setTimeout(resolve, 25));
  assert.equal(compositionEntered, true, 'must call v4/conversation/contextComposition before first prompt');
  assert.equal(
    harness.calls.some((call) => call.method === 'session/send'),
    false,
    'session/send must wait until v4/conversation/contextComposition resolves',
  );

  resolveComposition();
  const outcome = await runPromise as { sessionId: string; success: boolean };
  assert.deepEqual(outcome, { sessionId: 'zcode-bot-mcp-ready', success: true });

  const methods = harness.calls.map((call) => call.method);
  const createIdx = methods.indexOf('session/create');
  const compositionIdx = methods.indexOf('v4/conversation/contextComposition');
  const sendIdx = methods.indexOf('session/send');
  assert.ok(createIdx >= 0 && compositionIdx > createIdx && sendIdx > compositionIdx, `unexpected RPC order: ${methods.join(' -> ')}`);

  const compositionCall = harness.calls[compositionIdx]!;
  assert.equal(compositionCall.params.sessionId, 'zcode-bot-mcp-ready');
  assert.equal(compositionCall.timeout, 10_000);
});

test('plain sessions without sessionMcpServers do not issue v4/conversation/contextComposition', async (t) => {
  t.mock.method(ZCodeMcpProvider.prototype, 'listServers', async () => ({
    user: [],
    project: [],
  }));

  const harness = createRuntimeHarness({ sessionId: 'zcode-plain-session' });
  t.mock.method(protocolClient, 'addSessionListener', harness.addListener);
  t.mock.method(protocolClient, 'removeSessionListener', harness.removeListener);
  t.mock.method(protocolClient, 'sendRequest', harness.sendRequest as typeof protocolClient.sendRequest);

  const runtime = new ZCodeRuntimeProvider();
  const outcome = await runtime.run(
    'plain prompt',
    {
      sessionId: 'app-plain-1',
      cwd: '/tmp/plain-workspace',
      projectPath: '/tmp/plain-workspace',
      suppressNotifications: true,
    },
    harness.writer,
    harness.context,
  ) as { sessionId: string; success: boolean };

  assert.deepEqual(outcome, { sessionId: 'zcode-plain-session', success: true });
  assert.equal(
    harness.calls.some((call) => call.method === 'v4/conversation/contextComposition'),
    false,
  );
  assert.equal(
    harness.calls.some((call) => call.method === 'session/send'),
    true,
  );
});

test('degrades cleanly and still sends session/send when v4/conversation/contextComposition returns -32601 or times out', async (t) => {
  t.mock.method(ZCodeMcpProvider.prototype, 'listServers', async () => ({
    user: [],
    project: [],
  }));

  for (const failure of [
    Object.assign(new Error('Method not found: v4/conversation/contextComposition'), { code: -32601 }),
    new Error('Request timed out after 10000ms'),
  ]) {
    const sessionId = failure.message.includes('Method not found')
      ? 'zcode-bot-legacy-engine'
      : 'zcode-bot-slow-mcp';
    const harness = createRuntimeHarness({
      sessionId,
      onContextComposition: async () => {
        throw failure;
      },
    });
    t.mock.method(protocolClient, 'addSessionListener', harness.addListener);
    t.mock.method(protocolClient, 'removeSessionListener', harness.removeListener);
    t.mock.method(protocolClient, 'sendRequest', harness.sendRequest as typeof protocolClient.sendRequest);

    const runtime = new ZCodeRuntimeProvider();
    const outcome = await runtime.run(
      'run despite readiness failure',
      {
        sessionId: `app-${sessionId}`,
        cwd: '/tmp/bot-workspace',
        projectPath: '/tmp/bot-workspace',
        suppressNotifications: true,
        sessionMcpServers: [
          {
            type: 'stdio',
            name: 'cloudcli-bot',
            command: 'node',
            args: ['bots-mcp.js'],
            env: { CLOUDCLI_BOT_MCP_TOKEN: 'tok-fallback' },
            isolation: 'session',
            alwaysLoad: true,
          },
        ],
      },
      harness.writer,
      harness.context,
    ) as { sessionId: string; success: boolean };

    assert.deepEqual(outcome, { sessionId, success: true });
    assert.equal(
      harness.calls.some((call) => call.method === 'v4/conversation/contextComposition'),
      true,
    );
    assert.equal(
      harness.calls.some((call) => call.method === 'session/send'),
      true,
    );
  }
});

test('disableMcp sends empty mcpServers without reading user MCP config and residentBetweenTurns=false archives idle tracking', async (t) => {
  let listServersCalled = false;
  t.mock.method(ZCodeMcpProvider.prototype, 'listServers', async () => {
    listServersCalled = true;
    return { user: [stdioServer({ name: 'cloudcli-execution' })], project: [] };
  });

  const archivedAppIds: string[] = [];
  t.mock.method(idleSessions, 'archive', async (appId: string) => {
    archivedAppIds.push(appId);
  });

  const harness = createRuntimeHarness({ sessionId: 'zcode-ephemeral-nomcp' });
  t.mock.method(protocolClient, 'addSessionListener', harness.addListener);
  t.mock.method(protocolClient, 'removeSessionListener', harness.removeListener);
  t.mock.method(protocolClient, 'sendRequest', harness.sendRequest as typeof protocolClient.sendRequest);

  const runtime = new ZCodeRuntimeProvider();
  try {
    const outcome = await runtime.run(
      'consolidate memory JSON',
      {
        sessionId: 'bot-consolidate-zcode-test-1',
        forceNewSession: true,
        residentBetweenTurns: false,
        disableMcp: true,
        unattended: true,
        toolAllowlist: [],
        cwd: '/tmp/bot-workspace',
        projectPath: '/tmp/bot-workspace',
        suppressNotifications: true,
      },
      harness.writer,
      harness.context,
    ) as { sessionId: string; success: boolean };

    assert.deepEqual(outcome, { sessionId: 'zcode-ephemeral-nomcp', success: true });
    assert.equal(listServersCalled, false, 'disableMcp must skip reading configured MCP servers');

    const createCall = harness.calls.find((call) => call.method === 'session/create');
    assert.ok(createCall, 'expected session/create call');
    assert.deepEqual(createCall.params.mcpServers, [], 'disableMcp must send explicit empty mcpServers list');
    assert.deepEqual(createCall.params.toolAllowlist, [], 'toolAllowlist must be forwarded to session/create');
    assert.equal(createCall.params.dynamicWorkflowEnabled, false);
    assert.equal(createCall.params.offPeakToolEnabled, false);
    assert.deepEqual(archivedAppIds, ['bot-consolidate-zcode-test-1']);
  } finally {
    idleSessions.forget('zcode-ephemeral-nomcp');
  }
});

test('onUserInputPersisted stays unset when aborted during waitForSessionMcpReady and fires true once session/send is acknowledged', async (t) => {
  t.mock.method(ZCodeMcpProvider.prototype, 'listServers', async () => ({
    user: [],
    project: [],
  }));

  let releaseContextComp!: () => void;
  let reachedContextComp!: () => void;
  const contextCompReached = new Promise<void>((resolve) => { reachedContextComp = resolve; });
  const harness1 = createRuntimeHarness({
    sessionId: 'zcode-abort-before-send',
    onContextComposition: async () => {
      reachedContextComp();
      await new Promise<void>((resolve) => { releaseContextComp = resolve; });
      return { ok: true };
    },
  });
  t.mock.method(protocolClient, 'addSessionListener', harness1.addListener);
  t.mock.method(protocolClient, 'removeSessionListener', harness1.removeListener);
  t.mock.method(protocolClient, 'sendRequest', harness1.sendRequest as typeof protocolClient.sendRequest);

  const runtime = new ZCodeRuntimeProvider();
  let persistedBeforeSend = false;
  try {
    const runPromise = runtime.run(
      'lost without contract',
      {
        sessionId: 'app-zcode-abort-early',
        cwd: '/tmp/bot-workspace',
        projectPath: '/tmp/bot-workspace',
        suppressNotifications: true,
        onUserInputPersisted: (persisted: boolean) => { persistedBeforeSend = persisted; },
        sessionMcpServers: [{
          type: 'http',
          name: 'cloudcli-im',
          url: 'http://127.0.0.1:3001/mcp/im',
          isolation: 'session',
          alwaysLoad: true,
        }],
      },
      harness1.writer,
      harness1.context,
    );
    await contextCompReached;
    assert.equal(await runtime.abort('app-zcode-abort-early'), true);
    releaseContextComp();
    await runPromise;

    assert.equal(persistedBeforeSend, false);
    assert.equal(harness1.calls.some((call) => call.method === 'session/send'), false);
  } finally {
    idleSessions.forget('zcode-abort-before-send');
  }

  // Once `session/send` is acknowledged, `onUserInputPersisted(true)` is reported.
  const harness2 = createRuntimeHarness({ sessionId: 'zcode-persisted-after-send' });
  t.mock.method(protocolClient, 'addSessionListener', harness2.addListener);
  t.mock.method(protocolClient, 'removeSessionListener', harness2.removeListener);
  t.mock.method(protocolClient, 'sendRequest', harness2.sendRequest as typeof protocolClient.sendRequest);
  let persistedAfterSend = false;
  try {
    await runtime.run(
      'persisted prompt',
      {
        sessionId: 'app-zcode-persisted',
        cwd: '/tmp/bot-workspace',
        projectPath: '/tmp/bot-workspace',
        suppressNotifications: true,
        onUserInputPersisted: (persisted: boolean) => { persistedAfterSend = persisted; },
      },
      harness2.writer,
      harness2.context,
    );
    assert.equal(persistedAfterSend, true);
  } finally {
    idleSessions.forget('zcode-persisted-after-send');
  }
});
