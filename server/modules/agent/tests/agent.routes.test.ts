import assert from 'node:assert/strict';
import * as nodeCrypto from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import type { AddressInfo } from 'node:net';
import { PassThrough } from 'node:stream';
import test from 'node:test';

import express from 'express';

import { createAgentRouter } from '../agent.routes.js';

type AgentDependencies = Parameters<typeof createAgentRouter>[0];
type Runner = import('@/shared/types.js').ProviderRunFunction;
type RunnerOverrides = Partial<Record<'queryClaude' | 'queryCodex' | 'queryOpenCode' | 'queryZCode' | 'queryAntigravity', Runner>>;

function createDependencies(
  overrides: Partial<AgentDependencies> & RunnerOverrides = {},
): AgentDependencies {
  const unexpectedProviderCall = async (): Promise<never> => {
    throw new Error('Provider runtime should not be called');
  };

  const { queryClaude, queryCodex, queryOpenCode, queryZCode, queryAntigravity, ...rest } = overrides;
  const runners: Partial<Record<import('@/shared/types.js').LLMProvider, Runner>> = {
    claude: queryClaude, codex: queryCodex, opencode: queryOpenCode, zcode: queryZCode, antigravity: queryAntigravity,
  };
  return {
    fileSystem: {} as AgentDependencies['fileSystem'],
    crypto: nodeCrypto,
    homeDirectory: () => '/home/test',
    spawnProcess: (() => { throw new Error('spawn should not run'); }) as unknown as
      AgentDependencies['spawnProcess'],
    platformMode: true,
    users: { getFirstUser: () => ({ id: 1, username: 'test-user' }) },
    apiKeys: { validateApiKey: () => undefined },
    githubTokens: { getActiveGithubToken: () => null },
    projects: { createProjectPath: () => ({ outcome: 'created' }) },
    models: {
      setSessionModel: () => null,
      setSessionEffort: () => null,
    } as unknown as AgentDependencies['models'],
    sessions: {
      getSessionById: () => null,
      getSessionByProviderSessionId: () => null,
      createAppSession: () => ({ sessionId: 'app-session-1' }),
      fetchHistory: async () => ({ messages: [], total: 0, hasMore: false, offset: 0, limit: null }),
    },
    // A registry stand-in: the runtime writes straight to the audience, which
    // is all the tests above this file's registration tests need.
    runs: {
      startRun: ((input: { connection: { send(data: string): void } | null }) => ({
        // The gateway writer's shape: a runtime that feature-detects it (codex)
        // hands it objects to serialize, as the real one expects.
        writer: { isWebSocketWriter: true, send: (data: unknown) => input.connection?.send(JSON.stringify(data)), getSessionId: () => null },
        events: [],
      })) as unknown as AgentDependencies['runs']['startRun'],
      completeRunIfCurrent: () => undefined,
      isProcessing: () => false,
      getRun: () => undefined,
      getRunById: () => undefined,
      replayEvents: () => ({
        events: [], lastSeq: 0, stale: false, streamEpoch: 'test-epoch', replayFromSeq: 1,
      }),
    },
    runtime: {
      run: (provider, command, options, writer) => (runners[provider] ?? unexpectedProviderCall)(command, options, writer),
      abort: async () => true,
      hasBackgroundWork: () => false,
    },
    GithubClient: class {} as unknown as AgentDependencies['GithubClient'],
    ...rest,
  };
}

/**
 * Silences the route's own logging for the duration of one case.
 *
 * The agent routes narrate what they do with emoji-prefixed `console.log`
 * lines ("🔄 Cloning repository", "✅ ..."), and the parallel test runner
 * forwards a child's console output through the same stdout it carries its
 * V8-serialized report frames on. A multi-byte character landing on a write
 * boundary desynchronizes the parent's frame parser, which is why this file —
 * the only one that drives those logging paths — intermittently failed with
 * "Unable to deserialize cloned data" and never with a failed assertion.
 *
 * These cases assert on responses, not on narration, so the narration goes.
 */
function silenceRouteLogging(): () => void {
  const original = { log: console.log, warn: console.warn, error: console.error };
  console.log = () => {};
  console.warn = () => {};
  console.error = () => {};
  return () => {
    console.log = original.log;
    console.warn = original.warn;
    console.error = original.error;
  };
}

async function withAgentServer(
  dependencies: AgentDependencies,
  run: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const app = express();
  app.use(express.json());
  app.use('/api/agent', createAgentRouter(dependencies));
  const server = app.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const restoreLogging = silenceRouteLogging();
  try {
    const address = server.address() as AddressInfo;
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    restoreLogging();
    // `close()` only stops accepting; fetch's keep-alive sockets would outlive
    // it and keep the worker alive with output still in flight.
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('Agent route passes an allowed permissionMode to the Claude runtime', async () => {
  for (const mode of ['default', 'acceptEdits', 'plan']) {
    assert.equal((await startClaudeRunWith({ permissionMode: mode })).permissionMode, mode);
  }
});

test('Agent route forwards an explicitly requested Claude mode, even \'default\'', async () => {
  // The fork's runtime pins any chat 'default' to the SDK default itself, so
  // the route only needs to carry the mode through (no enforce flag).
  const explicit = await startClaudeRunWith({ permissionMode: 'default' });
  assert.equal(explicit.permissionMode, 'default');
  const implicit = await startClaudeRunWith({});
  assert.equal(implicit.permissionMode, 'bypassPermissions');
});

test('Agent route rejects modes a provider cannot honour', async () => {
  await withAgentServer(createDependencies(), async (baseUrl) => {
    const post = (body: Record<string, unknown>) => fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectPath: '/workspace/project', message: 'Run', stream: false, ...body }),
    });
    for (const [provider, permissionMode] of [['codex', 'default'], ['codex', 'plan'], ['claude', 'yolo']] as const) {
      const response = await post({ provider, permissionMode });
      assert.equal(response.status, 400, `${provider}/${String(permissionMode)}`);
      const body = await response.json() as { error: string };
      assert.match(body.error, /permissionMode must be one of/);
    }
  });
});

test('Agent capabilities list the permission modes per provider behind the same API key check', async () => {
  // Self-hosted mode so the key check itself is exercised; the default
  // dependencies above run in platform mode, where a proxy already authed.
  await withAgentServer(createDependencies({
    platformMode: false,
    apiKeys: { validateApiKey: (key: string) => (key === 'good-key' ? { id: 1 } : undefined) },
  } as Partial<AgentDependencies>), async (baseUrl) => {
    const headers = { 'x-api-key': 'good-key' };
    const body = await (await fetch(`${baseUrl}/api/agent/capabilities`, { headers })).json() as { permissionModes: Record<string, string[]> };
    assert.equal(body.permissionModes.cursor, undefined);
    assert.deepEqual(body.permissionModes.codex, ['bypassPermissions', 'acceptEdits']);
    assert.ok(body.permissionModes.claude.includes('acceptEdits'));
    assert.equal((await fetch(`${baseUrl}/api/agent/capabilities`, { headers: { 'x-api-key': 'wrong' } })).status, 401);
  });
});

test('Agent route rejects missing project input before invoking provider dependencies', async () => {
  await withAgentServer(createDependencies(), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ message: 'Inspect this project', stream: false }),
    });
    const body = await response.json() as { error: string };

    assert.equal(response.status, 400);
    assert.equal(body.error, 'Either githubUrl, projectPath, or sessionId is required');
  });
});

test('Agent route validates API keys through the injected repository', async () => {
  const receivedKeys: string[] = [];
  await withAgentServer(createDependencies({
    platformMode: false,
    apiKeys: {
      validateApiKey: (apiKey) => {
        receivedKeys.push(apiKey);
        return undefined;
      },
    },
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'invalid-key' },
      body: JSON.stringify({ projectPath: '/workspace/project', message: 'Run' }),
    });
    assert.equal(response.status, 401);
  });

  assert.deepEqual(receivedKeys, ['invalid-key']);
});

test('Agent route rejects GitHub lookalike hosts before cloning', async () => {
  await withAgentServer(createDependencies(), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        githubUrl: 'https://github.com.evil.example/owner/repo',
        message: 'Run',
        stream: false,
      }),
    });
    const body = await response.json() as { error: string };

    assert.equal(response.status, 500);
    assert.equal(body.error, 'Invalid GitHub URL');
  });
});

test('GitHub cloning keeps credentials out of arguments and remote URL', async () => {
  const token = 'secret-token';
  let cloneArgs: readonly string[] = [];
  let cloneEnvironment: NodeJS.ProcessEnv | undefined;
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough;
    stderr: PassThrough;
  };
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => { throw new Error('missing'); },
      mkdir: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    githubTokens: { getActiveGithubToken: () => token },
    spawnProcess: ((_command: string, args: readonly string[], options: { env?: NodeJS.ProcessEnv }) => {
      cloneArgs = args;
      cloneEnvironment = options.env;
      process.nextTick(() => child.emit('error', new Error('expected test failure')));
      return child;
    }) as unknown as AgentDependencies['spawnProcess'],
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        githubUrl: 'https://github.com/owner/repo.git',
        message: 'Run',
        stream: false,
      }),
    });
    assert.equal(response.status, 500);
  });

  assert.deepEqual(cloneArgs.slice(0, 5), [
    'clone', '--depth', '1', '--', 'https://github.com/owner/repo.git',
  ]);
  assert.equal(cloneArgs.length, 6);
  assert.equal(cloneArgs.join(' ').includes(token), false);
  assert.equal(cloneEnvironment?.CLOUDCLI_GITHUB_TOKEN, token);
  assert.equal(cloneEnvironment?.GIT_CONFIG_KEY_0, 'credential.helper');
  assert.equal(cloneEnvironment?.GIT_CONFIG_VALUE_0, '');
  assert.equal(cloneEnvironment?.GIT_CONFIG_KEY_1, 'credential.https://github.com.helper');
});

test('Agent route reuses a matching checkout without cloning or deleting it', async () => {
  const spawnedArguments: string[][] = [];
  const removedPaths: string[] = [];
  const spawnProcess = ((_command: string, args: readonly string[]) => {
    spawnedArguments.push([...args]);
    const child = new EventEmitter() as EventEmitter & {
      stdout: PassThrough;
      stderr: PassThrough;
    };
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    process.nextTick(() => {
      child.stdout.end('https://github.com/owner/repo.git\n');
      child.emit('close', 0);
    });
    return child;
  }) as unknown as AgentDependencies['spawnProcess'];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
      rm: async (targetPath: string) => { removedPaths.push(targetPath); },
    } as unknown as AgentDependencies['fileSystem'],
    spawnProcess,
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'default-model' }),
      setSessionModel: () => null,
      setSessionEffort: () => null,
    } as unknown as AgentDependencies['models'],
    queryClaude: (async () => undefined) as Runner,
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        githubUrl: 'https://github.com/owner/repo.git',
        projectPath: '/home/test/.claude/external-projects/existing',
        message: 'Run',
        stream: false,
        cleanup: true,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(spawnedArguments, [['config', '--get', 'remote.origin.url']]);
  assert.deepEqual(removedPaths, []);
});

test('Agent route starts opencode on the catalog default when the request names no model', async () => {
  const opencodeCalls: { model?: string }[] = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async (provider: string) => ({ OPTIONS: [], DEFAULT: `${provider}-catalog-default` }),
      setSessionModel: () => null,
      setSessionEffort: () => null,
    } as unknown as AgentDependencies['models'],
    queryOpenCode: (async (_prompt: string, options: { model?: string }) => {
      opencodeCalls.push(options);
    }) as unknown as Runner,
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider: 'opencode',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(opencodeCalls.map((call) => call.model), ['opencode-catalog-default']);
});

test('Agent route records the requested model and effort on a new app session', async () => {
  const writes: string[] = [];
  const opencodeCalls: { model?: string; effort?: string }[] = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({
        OPTIONS: [{
          value: 'opencode-go/deepseek-v4.1-flash',
          label: 'DeepSeek V4.1 Flash',
          effort: { values: [{ value: 'low' }, { value: 'high' }, { value: 'max' }] },
        }],
        DEFAULT: 'opencode-go/deepseek-v4.1-flash',
      }),
      setSessionModel: (_provider: string, sessionId: string, model: string) => {
        writes.push(`model:${sessionId}:${model}`);
        return null;
      },
      setSessionEffort: (_provider: string, sessionId: string, effort: string) => {
        writes.push(`effort:${sessionId}:${effort}`);
        return null;
      },
    } as unknown as AgentDependencies['models'],
    queryOpenCode: (async (_prompt: string, options: { model?: string; effort?: string }) => {
      opencodeCalls.push(options);
    }) as unknown as Runner,
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider: 'opencode',
        model: 'opencode-go/deepseek-v4.1-flash',
        effort: 'max',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  // The composer reads the session row back; without this write it opened on
  // the browser's per-provider default instead of the effort the run used.
  assert.deepEqual(writes, [
    'model:app-session-1:opencode-go/deepseek-v4.1-flash',
    'effort:app-session-1:max',
  ]);
  assert.equal(opencodeCalls[0]?.effort, 'max');
});

test('Agent route pins an omitted effort to default on a new app session', async () => {
  const writes: string[] = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'opencode-catalog-default' }),
      setSessionModel: (_provider: string, sessionId: string, model: string) => {
        writes.push(`model:${sessionId}:${model}`);
        return null;
      },
      setSessionEffort: (_provider: string, sessionId: string, effort: string) => {
        writes.push(`effort:${sessionId}:${effort}`);
        return null;
      },
    } as unknown as AgentDependencies['models'],
    queryOpenCode: (async () => undefined) as unknown as Runner,
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider: 'opencode',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  // `default` is an explicit choice: reopening the session must not inherit a
  // later per-provider preference from the browser.
  assert.deepEqual(writes, [
    'model:app-session-1:opencode-catalog-default',
    'effort:app-session-1:default',
  ]);
});

test('Agent route continues with the effort recorded for the session', async () => {
  const opencodeCalls: { effort?: string }[] = [];
  const writes: string[] = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'catalog-default' }),
      setSessionModel: (_provider: string, sessionId: string, model: string) => {
        writes.push(`model:${sessionId}:${model}`);
        return null;
      },
      setSessionEffort: (_provider: string, sessionId: string, effort: string) => {
        writes.push(`effort:${sessionId}:${effort}`);
        return null;
      },
    } as unknown as AgentDependencies['models'],
    sessions: {
      getSessionById: (sessionId: string) => (sessionId === 'session-1'
        ? {
          session_id: 'session-1',
          provider: 'opencode',
          provider_session_id: 'ses_1',
          project_path: '/home/test/project',
          model: 'opencode-go/deepseek-v4.1-flash',
          effort: 'max',
        }
        : null),
      getSessionByProviderSessionId: () => null,
      createAppSession: () => { throw new Error('a continued session must not create a row'); },
      fetchHistory: async () => ({ messages: [], total: 0, hasMore: false, offset: 0, limit: null }),
    },
    queryOpenCode: (async (_prompt: string, options: { effort?: string }) => {
      opencodeCalls.push(options);
    }) as unknown as Runner,
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        sessionId: 'session-1',
        message: 'Run',
        provider: 'opencode',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  // A follow-up that names no effort must not reset the engine's max variant,
  // and there is nothing new to persist.
  assert.equal(opencodeCalls[0]?.effort, 'max');
  assert.deepEqual(writes, []);
});

/**
 * Drives one `stream: false` request whose provider emits the given frames,
 * and returns the JSON body. Frames are handed to the run writer the route
 * injects, which serializes every one of them the way the gateway does.
 */
async function collectFrames(
  provider: 'claude' | 'opencode',
  frames: Record<string, unknown>[],
): Promise<{ status: number; body: { messages?: Record<string, unknown>[] } }> {
  const emit = (async (_prompt: string, _options: unknown, writer: { send(data: unknown): void }) => {
    for (const frame of frames) {
      writer.send(frame);
    }
  }) as unknown as Runner;
  let status = 0;
  let body: { messages?: Record<string, unknown>[] } = {};

  await withAgentServer(createDependencies({
    fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'catalog-default' }),
      setSessionModel: () => null,
      setSessionEffort: () => null,
    } as unknown as AgentDependencies['models'],
    queryClaude: emit as unknown as Runner,
    queryOpenCode: emit,
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectPath: '/home/test/project', message: 'Run', provider, stream: false }),
    });
    status = response.status;
    body = await response.json() as typeof body;
  });

  return { status, body };
}

test('Agent route assembles a reply streamed as deltas into one text message', async () => {
  const { status, body } = await collectFrames('opencode', [
    { kind: 'thinking', provider: 'opencode', sessionId: 'app-session-1', content: 'thinking' },
    { kind: 'stream_delta', id: 'row-1', provider: 'opencode', sessionId: 'app-session-1', content: '你好' },
    { kind: 'stream_delta', id: 'row-1', provider: 'opencode', sessionId: 'app-session-1', content: '，世界' },
    { kind: 'stream_end', provider: 'opencode', sessionId: 'app-session-1' },
    { kind: 'complete', provider: 'opencode', success: true },
  ]);

  assert.equal(status, 200);
  assert.deepEqual(body.messages, [{
    id: 'row-1',
    sessionId: 'app-session-1',
    provider: 'opencode',
    kind: 'text',
    role: 'assistant',
    content: '你好，世界',
  }]);
});

test('Agent route keeps whole text frames instead of doubling a provider that also streams', async () => {
  // Codex and Claude send both: deltas while the model talks, then the
  // completed message. Only the completed message is the reply.
  const { status, body } = await collectFrames('claude', [
    { kind: 'stream_delta', role: 'assistant', provider: 'claude', content: 'done' },
    { kind: 'text', role: 'assistant', provider: 'claude', content: 'done' },
    // A compaction reports itself as an assistant row, but it is not a reply.
    { kind: 'text', role: 'assistant', provider: 'claude', content: 'Compacted · auto', compact: { phase: 'done' } },
  ]);

  assert.equal(status, 200);
  assert.deepEqual(body.messages, [
    { kind: 'text', role: 'assistant', provider: 'claude', content: 'done' },
  ]);
});

test('Agent route leaves user echoes and subagent speech out of the reply', async () => {
  const { status, body } = await collectFrames('opencode', [
    { kind: 'stream_delta', role: 'assistant', provider: 'opencode', content: 'parent ' },
    { kind: 'stream_delta', role: 'assistant', provider: 'opencode', parentToolUseId: 'tool-1', content: 'child' },
    { kind: 'stream_delta', role: 'user', provider: 'opencode', content: 'echo' },
    // No stream_end: an aborted run still has the reply it produced.
  ]);

  assert.equal(status, 200);
  assert.deepEqual(body.messages?.map((message) => message.content), ['parent ']);
});

test('Agent route starts codex on the catalog default when the request names no model', async () => {
  const codexCalls: { model?: string }[] = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      // `getProviderModels` resolves to a `ProviderModelsDefinition` - `OPTIONS`
      // and `DEFAULT`, with nothing wrapped around it.
      getProviderModels: async () => ({ OPTIONS: [], DEFAULT: 'catalog-default' }),
      setSessionModel: () => null,
      setSessionEffort: () => null,
    } as unknown as AgentDependencies['models'],
    queryCodex: (async (_prompt: string, options: { model?: string }) => {
      codexCalls.push(options);
    }) as unknown as Runner,
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider: 'codex',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(codexCalls.map((call) => call.model), ['catalog-default']);
});

/**
 * Runs one Agent request with no `model` against stub catalogs and returns the
 * model each provider runtime was started with, plus the catalogs read.
 */
async function runWithoutModel(
  provider: 'claude',
  catalogs: Record<string, { OPTIONS: { value: string; isCustom?: boolean }[]; DEFAULT: string; CUSTOM_MODELS_ONLY?: boolean }>,
  requestedModel?: string,
): Promise<{ models: (string | undefined)[]; catalogReads: string[] }> {
  const models: (string | undefined)[] = [];
  const catalogReads: string[] = [];
  const recordModel = (async (_prompt: string, options: { model?: string }) => {
    models.push(options.model);
  }) as unknown as Runner;

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async (catalogProvider: string) => {
        catalogReads.push(catalogProvider);
        return catalogs[catalogProvider];
      },
      setSessionModel: () => null,
      setSessionEffort: () => null,
    } as unknown as AgentDependencies['models'],
    queryClaude: recordModel,
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        provider,
        stream: false,
        ...(requestedModel ? { model: requestedModel } : {}),
      }),
    });
    assert.equal(response.status, 200);
  });

  return { models, catalogReads };
}

async function startClaudeRunWith(extraBody: Record<string, unknown>): Promise<{ unattended?: boolean; permissionMode?: string; enforcePermissionMode?: boolean }> {
  const runOptions: { unattended?: boolean; permissionMode?: string; enforcePermissionMode?: boolean }[] = [];
  await withAgentServer(createDependencies({
    fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({ OPTIONS: [{ value: 'sonnet' }], DEFAULT: 'sonnet' }),
      setSessionModel: () => null,
      setSessionEffort: () => null,
    } as unknown as AgentDependencies['models'],
    queryClaude: (async (_prompt: string, options: { unattended?: boolean; permissionMode?: string; enforcePermissionMode?: boolean }) => {
      runOptions.push(options);
    }) as unknown as Runner,
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ projectPath: '/home/test/project', message: 'Run', provider: 'claude', stream: false, ...extraBody }),
    });
    assert.equal(response.status, 200);
  });

  assert.equal(runOptions.length, 1);
  return runOptions[0];
}

test('Agent route marks a Claude run unattended by default, as no person can answer an MCP server there', async () => {
  assert.equal((await startClaudeRunWith({})).unattended, true);
});

test('Agent route runs Claude attended when the caller says a person is watching', async () => {
  const attended = await startClaudeRunWith({ unattended: false });
  assert.equal(attended.unattended, false);
  // The runtime test pins that onElicitation survives this mode.
  assert.equal(attended.permissionMode, 'bypassPermissions');
  // curl -d sends every field as a string, as it does for stream and cleanup.
  assert.equal((await startClaudeRunWith({ unattended: 'false' })).unattended, false);
});

test('Agent route keeps a Claude run unattended for any value other than false', async () => {
  // Waiting on a form nobody sees holds the run, so a malformed value keeps the declining default.
  for (const value of [true, 'true', 'no', 0, null]) {
    assert.equal((await startClaudeRunWith({ unattended: value })).unattended, true, `unattended: ${JSON.stringify(value)}`);
  }
});

test('Agent route starts Claude on the first custom model while only custom models are listed', async () => {
  // What the Providers service returns with "Use only my models" on.
  const customOnly = (value: string) => ({
    OPTIONS: [{ value, isCustom: true }, { value: `${value}-mini`, isCustom: true }],
    DEFAULT: value,
    CUSTOM_MODELS_ONLY: true,
  });
  const catalogs = { claude: customOnly('gateway/claude') };

  assert.deepEqual(await runWithoutModel('claude', catalogs), {
    models: ['gateway/claude'],
    catalogReads: ['claude'],
  });
  // A model named in the request still wins.
  assert.deepEqual((await runWithoutModel('claude', catalogs, 'opus')).models, ['opus']);
});

test('Agent route starts Claude on its built-in default while built-in models are listed', async () => {
  const catalogs = {
    claude: {
      OPTIONS: [{ value: 'default', isCustom: false }, { value: 'gateway/claude', isCustom: true }],
      DEFAULT: 'default',
      CUSTOM_MODELS_ONLY: false,
    },
  };

  // Claude's built-in DEFAULT is what its runtime falls back to anyway.
  assert.deepEqual((await runWithoutModel('claude', catalogs)).models, ['default']);
});

test('Cursor retirement rejects new runs and old sessions before invoking any provider', async () => {
  const deps = createDependencies();
  deps.sessions.getSessionById = (sessionId) => ({
    session_id: sessionId, provider: 'cursor', provider_session_id: 'native-id', project_path: '/workspace/legacy',
  });
  await withAgentServer(deps, async (baseUrl) => {
    for (const body of [{ provider: 'cursor', projectPath: '/workspace/legacy' },
      { sessionId: 'legacy' }, { sessionId: 'legacy', provider: 'claude' }]) {
      const response = await fetch(`${baseUrl}/api/agent`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...body, message: 'Run' }),
      });
      assert.equal(response.status, 410);
      assert.equal((await response.json() as { code: string }).code, 'PROVIDER_RETIRED');
    }
  });
});

test('Agent route reads no model catalog for a continued session of an unregistered provider', async () => {
  // A legacy row (e.g. 'gemini', removed in #964) has no catalog: the
  // Providers service throws "Unsupported provider" for it. Continuing such a
  // session runs no provider runtime, as before, instead of failing on the
  // catalog read.
  const catalogReads: string[] = [];

  await withAgentServer(createDependencies({
    fileSystem: {
      access: async () => undefined,
    } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async (catalogProvider: string) => {
        catalogReads.push(catalogProvider);
        throw new Error(`Unsupported provider "${catalogProvider}"`);
      },
    } as unknown as AgentDependencies['models'],
    sessions: {
      getSessionById: () => ({
        session_id: 'legacy-session',
        provider: 'gemini',
        provider_session_id: null,
        project_path: '/home/test/project',
      }),
      getSessionByProviderSessionId: () => null,
      createAppSession: () => { throw new Error('a continued session must not create a row'); },
      fetchHistory: async () => ({ messages: [], total: 0, hasMore: false, offset: 0, limit: null }),
    },
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Run',
        sessionId: 'legacy-session',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
  });

  assert.deepEqual(catalogReads, []);
});

test('Agent route accepts antigravity provider and passes bypassPermissions with model and effort', async () => {
  let invokedOptions: Record<string, unknown> | null = null;
  await withAgentServer(createDependencies({
    fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({
        OPTIONS: [{ value: 'gemini-4-neon' }],
        DEFAULT: 'gemini-4-argon',
        EFFORT_LEVELS: ['low', 'medium', 'high'],
      }),
      setSessionModel: () => null,
      setSessionEffort: () => null,
    } as unknown as AgentDependencies['models'],
    queryAntigravity: (async (_prompt: string, options: Record<string, unknown>, writer: { send(msg: unknown): void }) => {
      invokedOptions = options;
      writer.send({ kind: 'complete', provider: 'antigravity', success: true });
    }) as unknown as Runner,
  }), async (baseUrl) => {
    const response = await fetch(`${baseUrl}/api/agent`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        projectPath: '/home/test/project',
        message: 'Test antigravity agent run',
        provider: 'antigravity',
        model: 'gemini-4-neon',
        effort: 'high',
        stream: false,
      }),
    });
    assert.equal(response.status, 200);
    assert.ok(invokedOptions !== null);
    assert.equal(invokedOptions.model, 'gemini-4-neon');
    assert.equal(invokedOptions.effort, 'high');
    assert.equal(invokedOptions.permissionMode, 'bypassPermissions');
  });
});

test('all active Agent providers dispatch through the shared runtime without changing run options', async () => {
  const calls: Array<{ provider: string; command: string; options: Record<string, unknown> }> = [];
  const dependencies = createDependencies({
    fileSystem: { access: async () => undefined } as unknown as AgentDependencies['fileSystem'],
    models: {
      getProviderModels: async () => ({ OPTIONS: [{ value: 'model' }], DEFAULT: 'model' }),
      setSessionModel: () => null,
      setSessionEffort: () => null,
    } as unknown as AgentDependencies['models'],
  });
  dependencies.runtime.run = async (provider, command, options, writer) => {
    calls.push({ provider, command, options });
    writer.send({ kind: 'complete', provider, success: true });
  };
  await withAgentServer(dependencies, async (baseUrl) => {
    for (const provider of ['claude', 'codex', 'opencode', 'zcode', 'antigravity']) {
      const response = await fetch(`${baseUrl}/api/agent`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ provider, projectPath: '/home/test/project', message: ' Run ', stream: false, unattended: false }),
      });
      assert.equal(response.status, 200, provider);
    }
  });
  assert.deepEqual(calls, ['claude', 'codex', 'opencode', 'zcode', 'antigravity'].map(provider => ({
    provider, command: 'Run', options: {
      projectPath: '/home/test/project', cwd: '/home/test/project', sessionId: 'app-session-1',
      model: 'model', effort: undefined, permissionMode: 'bypassPermissions',
      ...(provider === 'claude' ? { unattended: false } : {}),
    },
  })));
});
