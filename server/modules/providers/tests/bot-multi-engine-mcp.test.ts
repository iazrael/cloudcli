import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import {
  closeConnection,
  initializeDatabase,
  projectsDb,
  sessionsDb,
} from '@/modules/database/index.js';
import {
  AntigravityAcpSessionManager,
  buildAntigravitySessionMcpPayload,
} from '@/modules/providers/list/antigravity/antigravity-acp-session-manager.js';
import { AntigravitySessionSynchronizer } from '@/modules/providers/list/antigravity/antigravity-session-synchronizer.provider.js';
import {
  closeClaudeResidentSessions,
  mergeClaudeSessionMcpServers,
  queryClaudeSDK,
} from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { ClaudeSessionSynchronizer } from '@/modules/providers/list/claude/claude-session-synchronizer.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import {
  codexAppServerTransport,
  type CodexAppServerHandlers,
} from '@/modules/providers/list/codex/codex-app-server.client.js';
import {
  buildCodexSessionMcpOptions,
  codexRuntime,
} from '@/modules/providers/list/codex/codex-runtime.provider.js';
import { CodexSessionSynchronizer } from '@/modules/providers/list/codex/codex-session-synchronizer.provider.js';
import {
  acquireCodexResidentSession,
  closeCodexResidentSessions,
  releaseCodexResidentSession,
} from '@/modules/providers/list/codex/codex-session-manager.js';
import { resolveSessionTitle } from '@/modules/providers/shared/sessions/session-title-resolution.js';
import { wrapWithBotContextEnvelope } from '@/shared/bot-context-envelope.js';
import type {
  ProviderRuntimeContext,
  ProviderRuntimeWriter,
  SessionDynamicMcpServer,
} from '@/shared/types.js';

import { createWorkspaceFixture } from './workspace-fixture.js';

const MOCK_BOT_API_URL = 'https://bot-mcp.invalid';

function createNoopWriter(userId = '1'): ProviderRuntimeWriter {
  return {
    userId,
    send() {},
    setSessionId() {},
  };
}

function createBaseClaudeContext(
  createQuery: NonNullable<ProviderRuntimeContext['createQuery']>,
): ProviderRuntimeContext {
  return {
    resolveProviderSessionId: () => null,
    resolveResumeModel: async (_sessionId, requestedModel) => requestedModel ?? undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS,
    isProviderInstalled: async () => true,
    normalizeMessage: () => [],
    createQuery,
  };
}

test('Claude mergeClaudeSessionMcpServers overlays dynamic servers onto a shallow copy without mutating user config', () => {
  const userServers = {
    'existing-tool': {
      type: 'stdio' as const,
      command: 'npx',
      args: ['existing-mcp'],
    },
    'cloudcli-bot': {
      type: 'stdio' as const,
      command: 'stale-cmd',
      args: [],
    },
  };
  const dynamicServers: SessionDynamicMcpServer[] = [
    {
      type: 'stdio',
      name: 'cloudcli-bot',
      command: '/usr/local/bin/node',
      args: ['/app/bots-mcp.js'],
      env: {
        CLOUDCLI_BOT_MCP_TOKEN: 'tok-v1',
        CLOUDCLI_BOT_API_URL: MOCK_BOT_API_URL,
      },
      isolation: 'session',
      alwaysLoad: true,
    },
    {
      type: 'http',
      name: 'aux-http',
      url: `${MOCK_BOT_API_URL}/mcp/aux`,
      headers: { Authorization: 'Bearer aux' },
      alwaysLoad: false,
    },
  ];

  const merged = mergeClaudeSessionMcpServers(userServers, dynamicServers);
  assert.ok(merged);
  assert.deepEqual(userServers['cloudcli-bot'], { type: 'stdio', command: 'stale-cmd', args: [] });
  assert.deepEqual(merged['existing-tool'], userServers['existing-tool']);
  assert.deepEqual(merged['cloudcli-bot'], {
    type: 'stdio',
    command: '/usr/local/bin/node',
    args: ['/app/bots-mcp.js'],
    env: {
      CLOUDCLI_BOT_MCP_TOKEN: 'tok-v1',
      CLOUDCLI_BOT_API_URL: MOCK_BOT_API_URL,
    },
    alwaysLoad: true,
  });
  assert.deepEqual(merged['aux-http'], {
    type: 'http',
    url: `${MOCK_BOT_API_URL}/mcp/aux`,
    headers: { Authorization: 'Bearer aux' },
    alwaysLoad: false,
  });
  assert.equal(mergeClaudeSessionMcpServers(null, undefined), undefined);
});

test('Claude runtime injects botSystemPrompt & sessionMcpServers, reuses resident process for same generation, and recycles on token rotation', async () => {
  const previousIdle = process.env.CLOUDCLI_CLAUDE_RESIDENT_IDLE_MS;
  process.env.CLOUDCLI_CLAUDE_RESIDENT_IDLE_MS = '60000';
  const tempCwd = await mkdtemp(path.join(os.tmpdir(), 'claude-bot-mcp-'));

  try {
    const capturedOptions: Array<Record<string, unknown>> = [];
    let spawnCount = 0;

    const createQuery: NonNullable<ProviderRuntimeContext['createQuery']> = ({ prompt, options }) => {
      spawnCount += 1;
      const instanceIndex = spawnCount;
      capturedOptions.push((options ?? {}) as Record<string, unknown>);

      const queue: Array<Record<string, unknown> | null> = [];
      const signal: { wake: (() => void) | null } = { wake: null };

      void (async () => {
        for await (const message of prompt) {
          const text = JSON.stringify(message);
          queue.push({
            type: 'system',
            subtype: 'init',
            session_id: `native-claude-${instanceIndex}`,
          });
          queue.push({
            type: 'result',
            subtype: 'success',
            session_id: `native-claude-${instanceIndex}`,
            result: `ack:${text.slice(0, 16)}`,
          });
          signal.wake?.();
        }
        queue.push(null);
        signal.wake?.();
      })();

      const iterator = (async function* () {
        for (;;) {
          if (queue.length === 0) {
            await new Promise<void>((resolve) => { signal.wake = resolve; });
            signal.wake = null;
            continue;
          }
          const next = queue.shift();
          if (next === null || next === undefined) {
            return;
          }
          yield next;
        }
      })();

      return Object.assign(iterator, {
        interrupt: async () => {},
        setModel: async () => {},
        setPermissionMode: async () => {},
        applyFlagSettings: async () => {},
      });
    };

    const botMcpV1: SessionDynamicMcpServer[] = [
      {
        type: 'stdio',
        name: 'cloudcli-bot',
        command: '/usr/local/bin/node',
        args: ['/app/bots-mcp.js'],
        env: { CLOUDCLI_BOT_MCP_TOKEN: 'gen-1', CLOUDCLI_BOT_API_URL: MOCK_BOT_API_URL },
        alwaysLoad: true,
      },
    ];
    const botMcpV2: SessionDynamicMcpServer[] = [
      {
        type: 'stdio',
        name: 'cloudcli-bot',
        command: '/usr/local/bin/node',
        args: ['/app/bots-mcp.js'],
        env: { CLOUDCLI_BOT_MCP_TOKEN: 'gen-2', CLOUDCLI_BOT_API_URL: MOCK_BOT_API_URL },
        alwaysLoad: true,
      },
    ];
    const l0Prompt = 'Bot: 发布检查\nRole & SOP (L0):\n只核对发版门禁。';

    const ctx = createBaseClaudeContext(createQuery);
    const sessionId = 'app-claude-bot-session';

    // Turn 1: spawns fresh process with systemPrompt.append + cloudcli-bot MCP.
    await queryClaudeSDK(
      '第一轮检查',
      {
        sessionId,
        cwd: tempCwd,
        residentBetweenTurns: true,
        suppressNotifications: true,
        botSystemPrompt: l0Prompt,
        sessionMcpServers: botMcpV1,
      },
      createNoopWriter(),
      ctx,
    );
    assert.equal(spawnCount, 1);
    assert.deepEqual(capturedOptions[0].systemPrompt, {
      type: 'preset',
      preset: 'claude_code',
      append: l0Prompt,
    });
    const firstMcp = capturedOptions[0].mcpServers as Record<string, Record<string, unknown>> | undefined;
    assert.equal(firstMcp?.['cloudcli-bot']?.alwaysLoad, true);
    assert.deepEqual(firstMcp?.['cloudcli-bot']?.env, {
      CLOUDCLI_BOT_MCP_TOKEN: 'gen-1',
      CLOUDCLI_BOT_API_URL: MOCK_BOT_API_URL,
    });

    // Turn 2 with identical token generation & L0 reuses the idle-resident process.
    await queryClaudeSDK(
      '第二轮检查',
      {
        sessionId,
        cwd: tempCwd,
        residentBetweenTurns: true,
        suppressNotifications: true,
        botSystemPrompt: l0Prompt,
        sessionMcpServers: botMcpV1,
      },
      createNoopWriter(),
      ctx,
    );
    assert.equal(spawnCount, 1, 'same token generation must preserve heldProcessCompatibilityKey');

    // Turn 3 after token rotation replaces the resident process with the new token.
    await queryClaudeSDK(
      '换代后检查',
      {
        sessionId,
        cwd: tempCwd,
        residentBetweenTurns: true,
        suppressNotifications: true,
        botSystemPrompt: l0Prompt,
        sessionMcpServers: botMcpV2,
      },
      createNoopWriter(),
      ctx,
    );
    assert.equal(spawnCount, 2, 'rotated token generation must recycle the resident process');
    const secondMcp = capturedOptions[1].mcpServers as Record<string, Record<string, unknown>> | undefined;
    assert.deepEqual(secondMcp?.['cloudcli-bot']?.env, {
      CLOUDCLI_BOT_MCP_TOKEN: 'gen-2',
      CLOUDCLI_BOT_API_URL: MOCK_BOT_API_URL,
    });
  } finally {
    closeClaudeResidentSessions();
    if (previousIdle === undefined) {
      delete process.env.CLOUDCLI_CLAUDE_RESIDENT_IDLE_MS;
    } else {
      process.env.CLOUDCLI_CLAUDE_RESIDENT_IDLE_MS = previousIdle;
    }
    await rm(tempCwd, { recursive: true, force: true });
  }
});

test('Codex buildCodexSessionMcpOptions emits mcp_servers config, env_vars, shell excludes, and order-independent fingerprints', () => {
  const resultA = buildCodexSessionMcpOptions([
    {
      type: 'stdio',
      name: 'cloudcli-bot',
      command: '/usr/local/bin/node',
      args: ['/app/bots-mcp.js'],
      env: {
        CLOUDCLI_BOT_MCP_TOKEN: 'tok-abc',
        CLOUDCLI_BOT_API_URL: MOCK_BOT_API_URL,
      },
    },
    {
      type: 'http',
      name: 'extra-http',
      url: `${MOCK_BOT_API_URL}/mcp/extra`,
      headers: { Authorization: 'Bearer h1' },
    },
  ]);

  const resultB = buildCodexSessionMcpOptions([
    {
      type: 'stdio',
      name: 'cloudcli-bot',
      command: '/usr/local/bin/node',
      args: ['/app/bots-mcp.js'],
      env: {
        CLOUDCLI_BOT_API_URL: MOCK_BOT_API_URL,
        CLOUDCLI_BOT_MCP_TOKEN: 'tok-abc',
      },
    },
    {
      type: 'http',
      name: 'extra-http',
      url: `${MOCK_BOT_API_URL}/mcp/extra`,
      headers: { Authorization: 'Bearer h1' },
    },
  ]);

  const resultRotated = buildCodexSessionMcpOptions([
    {
      type: 'stdio',
      name: 'cloudcli-bot',
      command: '/usr/local/bin/node',
      args: ['/app/bots-mcp.js'],
      env: {
        CLOUDCLI_BOT_API_URL: MOCK_BOT_API_URL,
        CLOUDCLI_BOT_MCP_TOKEN: 'tok-xyz',
      },
    },
  ]);

  assert.deepEqual(resultA.config['mcp_servers.cloudcli-bot'], {
    command: '/usr/local/bin/node',
    args: ['/app/bots-mcp.js'],
    env_vars: ['CLOUDCLI_BOT_API_URL', 'CLOUDCLI_BOT_MCP_TOKEN'],
  });
  assert.deepEqual(resultA.config['mcp_servers.extra-http'], {
    url: `${MOCK_BOT_API_URL}/mcp/extra`,
    http_headers: { Authorization: 'Bearer h1' },
  });
  assert.deepEqual(resultA.env, {
    CLOUDCLI_BOT_API_URL: MOCK_BOT_API_URL,
    CLOUDCLI_BOT_MCP_TOKEN: 'tok-abc',
  });
  assert.deepEqual(resultA.excludeEnvNames.sort(), ['CLOUDCLI_BOT_API_URL', 'CLOUDCLI_BOT_MCP_TOKEN']);
  assert.ok(resultA.fingerprint.length === 64);
  assert.equal(resultA.fingerprint, resultB.fingerprint);
  assert.notEqual(resultA.fingerprint, resultRotated.fingerprint);
  assert.equal(buildCodexSessionMcpOptions(undefined).fingerprint, '');
});

test('Codex resident session passes developerInstructions, reuses on matching fingerprint, and replaces on dynamic MCP rotation', async (t) => {
  let openCount = 0;
  const threadCalls: Array<{ method: string; params: Record<string, unknown>; openOptions: unknown }> = [];

  t.mock.method(codexAppServerTransport, 'open', async (
    _handlers: CodexAppServerHandlers,
    openOptions?: unknown,
  ) => {
    openCount += 1;
    const threadId = 'thread-codex-bot-1';
    return {
      async call(method: string, params: Record<string, unknown>) {
        if (method === 'thread/start' || method === 'thread/resume') {
          threadCalls.push({ method, params, openOptions });
          return { thread: { id: threadId } };
        }
        return {};
      },
      close() {},
      waitForExit: () => Promise.resolve(),
    };
  });

  try {
    const base = {
      appSessionId: 'app-codex-bot-reuse',
      userId: '1',
      nativeThreadId: null as string | null,
      workingDirectory: process.cwd(),
      approvalPolicy: 'on-request',
      sandbox: 'workspace-write' as const,
      sandboxPolicy: { type: 'workspaceWrite' as const, networkAccess: false },
      dynamicMcpFingerprint: 'fp-gen-1',
      developerInstructions: 'Bot: 发布检查\n只核对发版阻塞项。',
    };

    const first = await acquireCodexResidentSession(base);
    releaseCodexResidentSession(base.appSessionId, { generation: first.generation });
    assert.equal(openCount, 1);
    assert.equal(threadCalls[0].method, 'thread/start');
    assert.equal(threadCalls[0].params.developerInstructions, base.developerInstructions);

    // Same fingerprint + same instructions reuses the resident process.
    const second = await acquireCodexResidentSession({
      ...base,
      nativeThreadId: first.threadId,
    });
    assert.equal(second.generation, first.generation);
    assert.equal(openCount, 1);
    releaseCodexResidentSession(base.appSessionId, { generation: second.generation });

    // Rotated fingerprint forces a fresh resident process with `thread/resume`.
    const third = await acquireCodexResidentSession({
      ...base,
      nativeThreadId: first.threadId,
      dynamicMcpFingerprint: 'fp-gen-2',
    });
    assert.notEqual(third.generation, first.generation);
    assert.equal(openCount, 2);
    assert.equal(threadCalls[1].method, 'thread/resume');
    assert.equal(threadCalls[1].params.developerInstructions, base.developerInstructions);
    releaseCodexResidentSession(base.appSessionId, { generation: third.generation });
  } finally {
    closeCodexResidentSessions();
  }
});

test('Codex short-connection runtime injects dynamic MCP config, env, shell_environment_policy.exclude, and developerInstructions', async (t) => {
  const previousResident = process.env.CLOUDCLI_CODEX_RESIDENT;
  process.env.CLOUDCLI_CODEX_RESIDENT = '0';

  let capturedOpenOptions: { env?: NodeJS.ProcessEnv } | undefined;
  let capturedThreadParams: Record<string, unknown> | undefined;

  t.mock.method(codexAppServerTransport, 'open', async (
    handlers: CodexAppServerHandlers,
    openOptions?: { env?: NodeJS.ProcessEnv },
  ) => {
    capturedOpenOptions = openOptions;
    return {
      async call(method: string, params: Record<string, unknown>) {
        if (method === 'config/read') {
          return { config: { shell_environment_policy: { exclude: ['USER_SECRET'] } } };
        }
        if (method === 'thread/start') {
          capturedThreadParams = params;
          return { thread: { id: 'thread-short-bot' } };
        }
        if (method === 'turn/start') {
          queueMicrotask(() => {
            handlers.onNotification?.('turn/completed', {
              turn: { id: 'turn-1', status: 'completed' },
            });
          });
          return { turn: { id: 'turn-1' } };
        }
        return {};
      },
      close() {},
      waitForExit: () => Promise.resolve(),
    };
  });

  try {
    await codexRuntime.run(
      '检查发布清单',
      {
        sessionId: 'app-codex-short-bot',
        cwd: process.cwd(),
        suppressNotifications: true,
        botSystemPrompt: 'Bot: 发布检查 L0',
        sessionMcpServers: [
          {
            type: 'stdio',
            name: 'cloudcli-bot',
            command: '/usr/local/bin/node',
            args: ['/app/bots-mcp.js'],
            env: {
              CLOUDCLI_BOT_MCP_TOKEN: 'short-tok-1',
              CLOUDCLI_BOT_API_URL: MOCK_BOT_API_URL,
            },
          },
        ],
      },
      createNoopWriter(),
      {
        resolveProviderSessionId: () => null,
        resolveResumeModel: async () => undefined,
        getProviderModels: async () => ({ DEFAULT: 'gpt-5', MODELS: [], OPTIONS: [] }),
        isProviderInstalled: async () => true,
        normalizeMessage: () => [],
      },
    );

    assert.equal(capturedOpenOptions?.env?.CLOUDCLI_BOT_MCP_TOKEN, 'short-tok-1');
    assert.equal(capturedThreadParams?.developerInstructions, 'Bot: 发布检查 L0');
    const threadConfig = capturedThreadParams?.config as Record<string, unknown>;
    assert.deepEqual(threadConfig['mcp_servers.cloudcli-bot'], {
      command: '/usr/local/bin/node',
      args: ['/app/bots-mcp.js'],
      env_vars: ['CLOUDCLI_BOT_API_URL', 'CLOUDCLI_BOT_MCP_TOKEN'],
    });
    const excludes = threadConfig['shell_environment_policy.exclude'] as string[];
    assert.ok(excludes.includes('USER_SECRET'));
    assert.ok(excludes.includes('CLOUDCLI_EXECUTION_SESSION'));
    assert.ok(excludes.includes('CLOUDCLI_BOT_MCP_TOKEN'));
    assert.ok(excludes.includes('CLOUDCLI_BOT_API_URL'));
  } finally {
    if (previousResident === undefined) {
      delete process.env.CLOUDCLI_CODEX_RESIDENT;
    } else {
      process.env.CLOUDCLI_CODEX_RESIDENT = previousResident;
    }
  }
});

test('Antigravity ACP session manager injects dynamic mcpServers, reuses same generation, and recycles on token rotation', async () => {
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  const previousDataDir = process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
  const fakeHome = await mkdtemp(path.join(os.tmpdir(), 'agy-bot-mcp-home-'));
  const workDir = path.join(fakeHome, 'workspace');
  fs.mkdirSync(workDir, { recursive: true });
  const framesLog = path.join(fakeHome, 'frames.log');
  const stubPath = path.join(fakeHome, 'agy-acp-stub.js');

  const payload = buildAntigravitySessionMcpPayload([
    {
      type: 'stdio',
      name: 'cloudcli-bot',
      command: '/usr/local/bin/node',
      args: ['/app/bots-mcp.js'],
      env: { CLOUDCLI_BOT_MCP_TOKEN: 'agy-tok-1', CLOUDCLI_BOT_API_URL: MOCK_BOT_API_URL },
    },
    {
      type: 'http',
      name: 'remote-http',
      url: `${MOCK_BOT_API_URL}/mcp/http`,
      headers: { Authorization: 'Bearer h' },
    },
  ]);
  assert.deepEqual(payload.mcpServers, [
    {
      name: 'cloudcli-bot',
      command: '/usr/local/bin/node',
      args: ['/app/bots-mcp.js'],
      env: [
        { name: 'CLOUDCLI_BOT_API_URL', value: MOCK_BOT_API_URL },
        { name: 'CLOUDCLI_BOT_MCP_TOKEN', value: 'agy-tok-1' },
      ],
    },
    {
      type: 'http',
      name: 'remote-http',
      url: `${MOCK_BOT_API_URL}/mcp/http`,
      headers: [{ name: 'Authorization', value: 'Bearer h' }],
    },
  ]);
  assert.equal(payload.fingerprint.length, 64);

  fs.writeFileSync(
    stubPath,
    `#!/usr/bin/env node
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const logPath = ${JSON.stringify(framesLog)};
const send = (frame) => process.stdout.write(JSON.stringify(frame) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buf += chunk;
  let i;
  while ((i = buf.indexOf('\\n')) >= 0) {
    const line = buf.slice(0, i).trim();
    buf = buf.slice(i + 1);
    if (!line) continue;
    const frame = JSON.parse(line);
    fs.appendFileSync(logPath, JSON.stringify({ ...frame, pid: process.pid }) + '\\n');
    if (frame.method === 'initialize') {
      send({ jsonrpc: '2.0', id: frame.id, result: { protocolVersion: 1 } });
    } else if (frame.method === 'session/new') {
      const sessionId = 'agy-conv-bot-1';
      const conversations = path.join(os.homedir(), '.gemini', 'antigravity-cli', 'conversations');
      fs.mkdirSync(conversations, { recursive: true });
      fs.writeFileSync(path.join(conversations, sessionId + '.db'), 'stub');
      send({ jsonrpc: '2.0', id: frame.id, result: { sessionId, modes: { availableModes: [{ id: 'default' }] }, models: { currentModelId: 'gemini-4' } } });
    } else if (frame.method === 'session/load') {
      send({ jsonrpc: '2.0', id: frame.id, result: { sessionId: frame.params.sessionId, modes: { availableModes: [{ id: 'default' }] }, models: { currentModelId: 'gemini-4' } } });
    }
  }
});
process.on('SIGTERM', () => process.exit(0));
`,
    { mode: 0o755 },
  );

  process.env.HOME = fakeHome;
  process.env.USERPROFILE = fakeHome;
  process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR = path.join(fakeHome, '.gemini', 'antigravity-cli');

  const manager = new AntigravityAcpSessionManager({ onSessionExit: () => {} }, stubPath);
  const botMcpV1: SessionDynamicMcpServer[] = [
    {
      type: 'stdio',
      name: 'cloudcli-bot',
      command: '/usr/local/bin/node',
      args: ['/app/bots-mcp.js'],
      env: { CLOUDCLI_BOT_MCP_TOKEN: 'agy-gen-1', CLOUDCLI_BOT_API_URL: MOCK_BOT_API_URL },
    },
  ];
  const botMcpV2: SessionDynamicMcpServer[] = [
    {
      type: 'stdio',
      name: 'cloudcli-bot',
      command: '/usr/local/bin/node',
      args: ['/app/bots-mcp.js'],
      env: { CLOUDCLI_BOT_MCP_TOKEN: 'agy-gen-2', CLOUDCLI_BOT_API_URL: MOCK_BOT_API_URL },
    },
  ];

  try {
    const h1 = await manager.acquire('app-agy-bot', { cwd: workDir, sessionMcpServers: botMcpV1 });
    assert.equal(h1.continuity, 'started');
    manager.release('app-agy-bot', h1);

    // Same token generation reuses resident process without respawning.
    const h2 = await manager.acquire('app-agy-bot', { cwd: workDir, sessionMcpServers: botMcpV1 });
    assert.equal(h2.continuity, 'reused');
    assert.equal(h2.client, h1.client);
    manager.release('app-agy-bot', h2);

    // Rotated token generation recycles the process and sends updated mcpServers in session/load.
    const h3 = await manager.acquire('app-agy-bot', { cwd: workDir, sessionMcpServers: botMcpV2 });
    assert.equal(h3.continuity, 'resumed');
    assert.notEqual(h3.client, h1.client);
    manager.release('app-agy-bot', h3);

    const frames = fs
      .readFileSync(framesLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { method: string; params: Record<string, unknown>; pid: number });

    const newFrame = frames.find((f) => f.method === 'session/new');
    const loadFrame = frames.find((f) => f.method === 'session/load');
    assert.ok(newFrame);
    assert.ok(loadFrame);
    assert.notEqual(newFrame.pid, loadFrame.pid);
    assert.deepEqual(newFrame.params.mcpServers, buildAntigravitySessionMcpPayload(botMcpV1).mcpServers);
    assert.deepEqual(loadFrame.params.mcpServers, buildAntigravitySessionMcpPayload(botMcpV2).mcpServers);
  } finally {
    await manager.destroyAll();
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    if (previousDataDir === undefined) delete process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
    else process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR = previousDataDir;
    await rm(fakeHome, { recursive: true, force: true });
  }
});

test('AntigravitySessionSynchronizer strips [CloudCLI Bot Context] envelope when deriving session title', async () => {
  const synchronizer = new AntigravitySessionSynchronizer() as unknown as {
    deriveSessionName(
      db: Database.Database,
      row: {
        id: string;
        title: string | null;
        workspace_uris: string | null;
        last_modified_time: string | null;
        parent_conversation_id: string | null;
        nesting_depth: number | null;
      },
    ): { name: string | null; generated: boolean };
  };

  const envelopedTitle = wrapWithBotContextEnvelope({
    botId: 'bot-1',
    botName: '发布检查',
    mode: 'interactive',
    contextBody: 'Role & SOP (L0):\n核对发版阻塞项',
    userPrompt: '请核对本周发布清单',
  });

  // Engine titles are suppressed only after the local Chinese title settled
  // (`auto_title_status` = 'generated'/'legacy'), so seed a settled row for the
  // suppression path and a pending row for the native-title-first path.
  const prevDbPath = process.env.DATABASE_PATH;
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'agy-sync-title-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(tempRoot, 'auth.db');
  await initializeDatabase();
  const settledSessionId = sessionsDb.createSession('agy-1', 'antigravity', tempRoot);
  sessionsDb.markAutoTitleStatus(settledSessionId, 'antigravity', 'agy-1', 'generated');
  sessionsDb.createSession('agy-2', 'antigravity', tempRoot);

  try {
    const derived = synchronizer.deriveSessionName({} as Database.Database, {
      id: 'agy-1',
      title: envelopedTitle,
      workspace_uris: null,
      last_modified_time: null,
      parent_conversation_id: null,
      nesting_depth: 0,
    });

    assert.deepEqual(derived, {
      name: '请核对本周发布清单',
      generated: true,
      source: 'engine',
    });

    const pendingDerived = synchronizer.deriveSessionName({} as Database.Database, {
      id: 'agy-2',
      title: envelopedTitle,
      workspace_uris: null,
      last_modified_time: null,
      parent_conversation_id: null,
      nesting_depth: 0,
    });

    assert.deepEqual(pendingDerived, {
      name: '请核对本周发布清单',
      generated: true,
      source: 'engine',
    });
  } finally {
    closeConnection();
    if (prevDbPath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = prevDbPath;
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
});

test('resolveSessionTitle preserves existing real titles for Bot sessions across all engines while non-Bot sessions adopt engine titles', () => {
  // Bot session with a real title (seeded or generated by BotTitleGenerator) is never overwritten by engine auto-title.
  assert.equal(
    resolveSessionTitle({
      nameLocked: false,
      isBotSession: true,
      existingName: '智能审批反模式与待验证',
      fallbackTitle: 'Untitled Antigravity Session',
      derived: { name: '整理每日巡检任务描述', generated: true },
    }),
    '智能审批反模式与待验证',
  );

  // Bot session still on a placeholder name can still fall back to a clean derived name.
  assert.equal(
    resolveSessionTitle({
      nameLocked: false,
      isBotSession: true,
      existingName: 'Untitled Session',
      fallbackTitle: 'Untitled Antigravity Session',
      derived: { name: '智能审批安全模型', generated: true },
    }),
    '智能审批安全模型',
  );

  // Non-Bot session continues to follow engine-generated titles normally.
  assert.equal(
    resolveSessionTitle({
      nameLocked: false,
      isBotSession: false,
      existingName: '帮我看看部署脚本',
      fallbackTitle: 'Untitled Antigravity Session',
      derived: { name: '排查部署脚本超时', generated: true },
    }),
    '排查部署脚本超时',
  );
});

test('ClaudeSessionSynchronizer and CodexSessionSynchronizer strip [CloudCLI Bot Context] envelopes and reject polluted generated titles', async () => {
  const prevDbPath = process.env.DATABASE_PATH;
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'cloudcli-bot-sync-title-'));
  const workspaceDir = await createWorkspaceFixture();

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempRoot, 'auth.db');
  await initializeDatabase();
  projectsDb.createProjectPath(workspaceDir, 'Sync Title Workspace');

  try {
    const envelopedPrompt = wrapWithBotContextEnvelope({
      botId: 'bot-sync',
      botName: '阿菲',
      mode: 'interactive',
      contextBody: 'Short-Term Workbench:\nActive Goals: 核对发版',
      userPrompt: '排查路由挂载顺序',
    });

    // 1) Claude synchronizer strips envelope from `last-prompt` and ignores polluted `ai-title`.
    const claudeSync = new ClaudeSessionSynchronizer() as unknown as {
      processSessionFile(
        filePath: string,
        nameMap: Map<string, string>,
      ): Promise<{ sessionId: string; sessionName?: string } | null>;
    };
    const claudeCleanFile = path.join(tempRoot, 'claude-clean.jsonl');
    fs.writeFileSync(
      claudeCleanFile,
      [
        JSON.stringify({ sessionId: 'claude-s1', cwd: workspaceDir, timestamp: '2026-12-23T00:00:00.000Z' }),
        JSON.stringify({ sessionId: 'claude-s1', type: 'last-prompt', lastPrompt: envelopedPrompt }),
      ].join('\n'),
      'utf8',
    );
    const claudeStripped = await claudeSync.processSessionFile(claudeCleanFile, new Map());
    assert.equal(claudeStripped?.sessionName, '排查路由挂载顺序');

    sessionsDb.createAppSession('app-claude-s2', 'claude', workspaceDir, '排查路由挂载顺序');
    sessionsDb.assignProviderSessionId('app-claude-s2', 'claude-s2');
    const claudePollutedFile = path.join(tempRoot, 'claude-polluted.jsonl');
    fs.writeFileSync(
      claudePollutedFile,
      [
        JSON.stringify({ sessionId: 'claude-s2', cwd: workspaceDir, timestamp: '2026-12-23T00:00:00.000Z' }),
        JSON.stringify({ sessionId: 'claude-s2', type: 'ai-title', aiTitle: 'CloudCLI Bot Context Greeting' }),
      ].join('\n'),
      'utf8',
    );
    const claudeKept = await claudeSync.processSessionFile(claudePollutedFile, new Map());
    assert.equal(claudeKept?.sessionName, 'Untitled Claude Session');
    assert.equal((claudeKept as { titleSource?: string } | null)?.titleSource, 'placeholder');
    await (claudeSync as unknown as ClaudeSessionSynchronizer).synchronizeFile(claudePollutedFile);
    assert.equal(sessionsDb.getSessionById('app-claude-s2')?.custom_name, '排查路由挂载顺序');

    // 2) Codex synchronizer strips envelope from `thread_name` and ignores polluted `thread_name`.
    const codexSync = new CodexSessionSynchronizer() as unknown as {
      processSessionFile(
        filePath: string,
        nameMap: Map<string, string>,
      ): Promise<{ sessionId: string; sessionName?: string } | null>;
    };
    const codexFile = path.join(tempRoot, 'codex-s1.jsonl');
    fs.writeFileSync(
      codexFile,
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-s1', cwd: workspaceDir } }),
      'utf8',
    );
    const codexStripped = await codexSync.processSessionFile(
      codexFile,
      new Map([['codex-s1', envelopedPrompt]]),
    );
    assert.equal(codexStripped?.sessionName, '排查路由挂载顺序');

    sessionsDb.createAppSession('app-codex-s1', 'codex', workspaceDir, '修复内存泄漏');
    sessionsDb.assignProviderSessionId('app-codex-s1', 'codex-s1');
    const codexKept = await codexSync.processSessionFile(
      codexFile,
      new Map([['codex-s1', '调用 bot_memory_invalidate 作废旧记忆']]),
    );
    assert.equal(codexKept?.sessionName, 'Untitled Codex Session');
    assert.equal((codexKept as { titleSource?: string } | null)?.titleSource, 'placeholder');
    sessionsDb.createSession('codex-s1', 'codex', workspaceDir, codexKept?.sessionName, undefined, undefined, codexFile, null, {
      source: 'placeholder',
      caller: 'sync:codex',
    });
    assert.equal(sessionsDb.getSessionById('app-codex-s1')?.custom_name, '修复内存泄漏');
  } finally {
    closeConnection();
    if (prevDbPath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = prevDbPath;
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
});
