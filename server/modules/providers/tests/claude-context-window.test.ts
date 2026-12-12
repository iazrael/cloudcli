import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { CLAUDE_PREDEFINED_MODELS } from '@/modules/providers/list/claude/claude-models.provider.js';
import { clearClaudeGatewayCache } from '@/modules/providers/list/claude/claude-gateway.js';
import { abortClaudeSDKSession, queryClaudeSDK } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { createProviderTokenUsageService } from '@/modules/providers/services/provider-token-usage.service.js';
import type { NormalizedMessage, ProviderRuntimeContext } from '@/shared/types.js';

/**
 * The context-window total comes from the effective window the SDK measures
 * (`getContextUsage()` — the active autocompact window) when available,
 * falling back to `result.modelUsage[model].contextWindow` when the control
 * request is unavailable or fails, and finally to local metadata /
 * `CONTEXT_WINDOW`.
 */

type Emitted = Record<string, unknown>;

type ScriptedOptions = {
  resumeProviderSessionId?: string | null;
  getContextUsage?: (options: { detail: 'summary' }) => Promise<unknown>;
};

/** Drives `queryClaudeSDK` through one scripted SDK stream and returns every message it sent. */
async function runScripted(
  appSessionId: string,
  stream: Emitted[],
  resumeOrOptions: string | null | ScriptedOptions = null,
): Promise<NormalizedMessage[]> {
  const opts: ScriptedOptions = typeof resumeOrOptions === 'object' && resumeOrOptions !== null
    ? resumeOrOptions
    : { resumeProviderSessionId: resumeOrOptions };
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-context-window-'));
  const sent: NormalizedMessage[] = [];
  const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
  const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });
  const context: ProviderRuntimeContext = {
    resolveProviderSessionId: () => opts.resumeProviderSessionId ?? null,
    resolveResumeModel: async () => undefined,
    getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
    normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
    isProviderInstalled: async () => true,
    createQuery: ({ prompt }) => {
      // Drain the held prompt like the CLI would read its stdin.
      void (async () => { for await (const _message of prompt) { /* read */ } })();
      const iterator = (async function* () { yield* stream; })();
      return Object.assign(iterator, {
        interrupt: async () => {},
        ...(opts.getContextUsage ? { getContextUsage: opts.getContextUsage } : {}),
      }) as never;
    },
  };

  try {
    await queryClaudeSDK('hello', { sessionId: appSessionId, cwd }, writer as never, context);
  } finally {
    await rm(cwd, { recursive: true, force: true });
  }
  return sent;
}

const tokenBudgets = (sent: NormalizedMessage[]) =>
  sent
    .filter((message) => message.kind === 'status' && message.text === 'token_budget')
    .map((message) => message.tokenBudget as { used: number; total: number });

const usage = { input_tokens: 12, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 2_000, output_tokens: 500 };

const assistant = (nativeId: string, model: string, extra: Emitted = {}) => ({
  type: 'assistant',
  session_id: nativeId,
  parent_tool_use_id: null,
  message: { role: 'assistant', model, content: [{ type: 'text', text: 'ok' }], usage },
  ...extra,
});

const result = (nativeId: string, modelUsage: Record<string, Emitted> | undefined) => ({
  type: 'result',
  subtype: 'success',
  session_id: nativeId,
  result: 'ok',
  duration_ms: 1,
  num_turns: 1,
  usage,
  ...(modelUsage ? { modelUsage } : {}),
});

const modelUsageEntry = (contextWindow: number | undefined, canonicalModel?: string) => ({
  inputTokens: 12,
  outputTokens: 500,
  cacheReadInputTokens: 40_000,
  cacheCreationInputTokens: 2_000,
  webSearchRequests: 0,
  costUSD: 0,
  ...(contextWindow === undefined ? {} : { contextWindow }),
  maxOutputTokens: 64_000,
  ...(canonicalModel ? { canonicalModel } : {}),
});

/** Runs a test body with CONTEXT_WINDOW set (or unset) and restores it afterwards. */
async function withContextWindowEnv(value: string | undefined, body: () => Promise<void>): Promise<void> {
  const previous = process.env.CONTEXT_WINDOW;
  if (value === undefined) {
    delete process.env.CONTEXT_WINDOW;
  } else {
    process.env.CONTEXT_WINDOW = value;
  }
  try {
    await body();
  } finally {
    if (previous === undefined) {
      delete process.env.CONTEXT_WINDOW;
    } else {
      process.env.CONTEXT_WINDOW = previous;
    }
  }
}

test('the live budget reports the window the SDK measured for a [1m] model', async () => {
  await withContextWindowEnv(undefined, async () => {
    const nativeId = 'native-1m';
    const sent = await runScripted('app-1m', [
      { type: 'system', subtype: 'init', session_id: nativeId },
      assistant(nativeId, 'claude-sonnet-5-5'),
      // Captured from the real CLI (2.1.295): the key carries the [1m] suffix
      // the assistant row's `message.model` lacks.
      result(nativeId, { 'claude-sonnet-5-5[1m]': modelUsageEntry(1_000_000, 'claude-sonnet-5-5') }),
    ]);

    const budgets = tokenBudgets(sent);
    assert.ok(budgets.length > 0);
    const last = budgets.at(-1)!;
    assert.equal(last.total, 1_000_000);
    // The reading itself is still the last request's prompt, not the turn's bill.
    assert.equal(last.used, 42_512);
  });
});

test('a reported window wins over an explicit CONTEXT_WINDOW', async () => {
  await withContextWindowEnv('160000', async () => {
    const nativeId = 'native-haiku';
    const sent = await runScripted('app-haiku', [
      { type: 'system', subtype: 'init', session_id: nativeId },
      assistant(nativeId, 'claude-haiku-4-5-20251001'),
      result(nativeId, { 'claude-haiku-4-5-20251001': modelUsageEntry(200_000) }),
    ]);

    assert.equal(tokenBudgets(sent).at(-1)!.total, 200_000);
  });
});

test('the main model\'s window is used, not a subagent model\'s', async () => {
  await withContextWindowEnv(undefined, async () => {
    const nativeId = 'native-subagent';
    const sent = await runScripted('app-subagent', [
      { type: 'system', subtype: 'init', session_id: nativeId },
      assistant(nativeId, 'claude-haiku-4-5', { parent_tool_use_id: 'toolu_agent' }),
      assistant(nativeId, 'claude-opus-4-6'),
      result(nativeId, {
        'claude-haiku-4-5': modelUsageEntry(200_000),
        'claude-opus-4-6[1m]': modelUsageEntry(1_000_000),
      }),
    ]);

    assert.equal(tokenBudgets(sent).at(-1)!.total, 1_000_000);
  });
});

test('CONTEXT_WINDOW stays the fallback when the SDK reports no window', async () => {
  await withContextWindowEnv('123456', async () => {
    const nativeId = 'native-no-window';
    const sent = await runScripted('app-no-window', [
      { type: 'system', subtype: 'init', session_id: nativeId },
      assistant(nativeId, 'claude-local'),
      result(nativeId, { 'claude-local': modelUsageEntry(undefined) }),
    ]);

    const budgets = tokenBudgets(sent);
    assert.ok(budgets.length > 0);
    assert.ok(budgets.every((budget) => budget.total === 123_456));
  });
});

test('the history-derived usage keeps the window the run reported', async () => {
  await withContextWindowEnv(undefined, async () => {
    const nativeId = 'native-history';
    await runScripted('app-history', [
      { type: 'system', subtype: 'init', session_id: nativeId },
      assistant(nativeId, 'claude-local'),
      // A self-hosted model behind ANTHROPIC_BASE_URL with CLAUDE_CODE_MAX_CONTEXT_TOKENS.
      result(nativeId, { 'claude-local': modelUsageEntry(262_144) }),
    ]);

    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-context-window-history-'));
    const transcriptPath = path.join(tempDirectory, `${nativeId}.jsonl`);
    try {
      await writeFile(transcriptPath, `${JSON.stringify({ type: 'assistant', message: { model: 'claude-local', usage } })}\n`);
      const service = createProviderTokenUsageService({
        getSessionById: () => ({
          session_id: 'app-history',
          provider: 'claude',
          provider_session_id: nativeId,
          jsonl_path: transcriptPath,
        }) as never,
        isProviderSessionSuperseded: () => false,
      });

      const reloaded = await service.getSessionTokenUsage('app-history');
      assert.equal(reloaded.total, 262_144);
      assert.equal(reloaded.used, 42_512);

      // A session no run has reported on still falls back to the setting.
      const otherService = createProviderTokenUsageService({
        getSessionById: () => ({
          session_id: 'app-other',
          provider: 'claude',
          provider_session_id: 'native-never-ran',
          jsonl_path: transcriptPath,
        }) as never,
        isProviderSessionSuperseded: () => false,
      });
      assert.equal((await otherService.getSessionTokenUsage('app-other')).total, 160_000);
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }
  });
});

test('a resumed session measures its first reading against the window it last reported', async () => {
  await withContextWindowEnv('160000', async () => {
    const nativeId = 'native-resumed';
    await runScripted('app-resumed', [
      { type: 'system', subtype: 'init', session_id: nativeId },
      assistant(nativeId, 'claude-opus-4-6'),
      result(nativeId, { 'claude-opus-4-6[1m]': modelUsageEntry(1_000_000, 'claude-opus-4-6') }),
    ]);

    const resumed = await runScripted('app-resumed', [
      { type: 'system', subtype: 'init', session_id: nativeId },
      assistant(nativeId, 'claude-opus-4-6'),
      result(nativeId, { 'claude-opus-4-6[1m]': modelUsageEntry(1_000_000, 'claude-opus-4-6') }),
    ], nativeId);

    const budgets = tokenBudgets(resumed);
    // No 160000 flash before the turn ends, and nothing re-sent when the window did not change.
    assert.deepEqual(budgets.map((budget) => budget.total), [1_000_000]);
  });
});

/** Runs one test body with MODEL_CONTEXT_WINDOWS set and restores it afterwards. */
async function withModelContextWindows(value: string | undefined, body: () => Promise<void>): Promise<void> {
  const previous = process.env.MODEL_CONTEXT_WINDOWS;
  if (value === undefined) delete process.env.MODEL_CONTEXT_WINDOWS;
  else process.env.MODEL_CONTEXT_WINDOWS = value;
  try {
    await body();
  } finally {
    if (previous === undefined) delete process.env.MODEL_CONTEXT_WINDOWS;
    else process.env.MODEL_CONTEXT_WINDOWS = previous;
  }
}

/**
 * Points the process home at a throwaway directory holding an OpenCode
 * models.dev catalog, so the local-metadata path is exercised without
 * depending on the machine's real ~/.local/share/opencode.
 *
 * `baseUrl` defaults to the OpenCode gateway (the catalog is only a valid
 * source there); pass null to simulate Claude running anywhere else.
 */
async function withLocalModelCatalog(
  families: Record<string, Record<string, number>>,
  body: () => Promise<void>,
  options: { baseUrl?: string | null } = {},
): Promise<void> {
  const baseUrl = options.baseUrl === undefined
    ? 'https://opencode.ai/inference/go/anthropic'
    : options.baseUrl;
  const homeDir = await mkdtemp(path.join(os.tmpdir(), 'claude-context-window-home-'));
  const originalHomedir = os.homedir;
  const previousBaseUrl = process.env.ANTHROPIC_BASE_URL;
  (os as any).homedir = () => homeDir;
  delete process.env.ANTHROPIC_BASE_URL;
  clearClaudeGatewayCache();
  try {
    if (baseUrl) {
      await mkdir(path.join(homeDir, '.claude'), { recursive: true });
      await writeFile(
        path.join(homeDir, '.claude', 'settings.json'),
        JSON.stringify({ env: { ANTHROPIC_BASE_URL: baseUrl } }),
      );
    }
    const dbPath = path.join(homeDir, '.local', 'share', 'opencode', 'opencode.db');
    await mkdir(path.dirname(dbPath), { recursive: true });
    const db = new Database(dbPath);
    try {
      db.exec('CREATE TABLE kv (key text PRIMARY KEY, value text NOT NULL);');
      const catalog: Record<string, unknown> = {};
      for (const [family, models] of Object.entries(families)) {
        catalog[family] = {
          models: Object.fromEntries(
            Object.entries(models).map(([modelId, context]) => [modelId, { limit: { context } }]),
          ),
        };
      }
      db.prepare('INSERT INTO kv (key, value) VALUES (?, ?)').run(
        'models-dev:v2:catalog',
        JSON.stringify({ updatedAt: 1, digest: 'd', body: JSON.stringify(catalog) }),
      );
    } finally {
      db.close();
    }
    await body();
  } finally {
    clearClaudeGatewayCache();
    (os as any).homedir = originalHomedir;
    if (previousBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
    else process.env.ANTHROPIC_BASE_URL = previousBaseUrl;
    await rm(homeDir, { recursive: true, force: true });
  }
}

const gatewayStream = (nativeId: string) => [
  { type: 'system', subtype: 'init', session_id: nativeId },
  assistant(nativeId, 'deepseek-v4.1-flash'),
  // A compatible gateway reports token counts but no `contextWindow`.
  result(nativeId, { 'deepseek-v4.1-flash': modelUsageEntry(undefined) }),
];

test('MODEL_CONTEXT_WINDOWS supplies a per-model window when the SDK reports none', async () => {
  await withContextWindowEnv(undefined, async () => {
    await withModelContextWindows('deepseek-v4.1-flash=777777', async () => {
      const sent = await runScripted('app-gateway-env', gatewayStream('native-gateway-env'));
      assert.equal(tokenBudgets(sent).at(-1)!.total, 777_777);
    });
  });
});

test('the cached models.dev catalog supplies the window the SDK did not report', async () => {
  await withContextWindowEnv(undefined, async () => {
    await withModelContextWindows(undefined, async () => {
      await withLocalModelCatalog({ 'opencode-go': { 'deepseek-v4.1-flash': 1_000_000 } }, async () => {
        const sent = await runScripted('app-gateway-catalog', gatewayStream('native-gateway-catalog'));
        assert.equal(tokenBudgets(sent).at(-1)!.total, 1_000_000);
      });
    });
  });
});

test('the OpenCode catalog stays out when Claude calls another endpoint', async () => {
  await withContextWindowEnv(undefined, async () => {
    await withModelContextWindows(undefined, async () => {
      await withLocalModelCatalog(
        { 'opencode-go': { 'deepseek-v4.1-flash': 1_000_000 } },
        async () => {
          const sent = await runScripted('app-other-gateway', gatewayStream('native-other-gateway'));
          // Another endpoint reports no window either, and the OpenCode cache
          // says nothing about it: the default stands instead of 1M.
          assert.equal(tokenBudgets(sent).at(-1)!.total, 160_000);
        },
        { baseUrl: 'https://gateway.example.com/anthropic' },
      );
    });
  });
});

test('the history-derived window falls back to the local catalog for a gateway model', async () => {
  await withContextWindowEnv(undefined, async () => {
    await withModelContextWindows(undefined, async () => {
      await withLocalModelCatalog({ 'opencode-go': { 'deepseek-v4.1-flash': 1_000_000 } }, async () => {
        const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-context-window-gateway-'));
        const transcriptPath = path.join(tempDirectory, 'native-gateway-history.jsonl');
        try {
          await writeFile(
            transcriptPath,
            `${JSON.stringify({ type: 'assistant', message: { model: 'deepseek-v4.1-flash', usage } })}\n`,
          );
          const service = createProviderTokenUsageService({
            getSessionById: () => ({
              session_id: 'app-gateway-history',
              provider: 'claude',
              provider_session_id: 'native-gateway-history',
              jsonl_path: transcriptPath,
            }) as never,
            isProviderSessionSuperseded: () => false,
          });

          const reloaded = await service.getSessionTokenUsage('app-gateway-history');
          assert.equal(reloaded.total, 1_000_000);
          assert.equal(reloaded.used, 42_512);
        } finally {
          await rm(tempDirectory, { recursive: true, force: true });
        }
      });
    });
  });
});

test('getContextUsage autocompact window beats result.modelUsage across live frames, reload, and resume', async () => {
  await withContextWindowEnv(undefined, async () => {
    const nativeId = 'native-autocompact-400k';
    const sent = await runScripted(
      'app-autocompact-400k',
      [
        { type: 'system', subtype: 'init', session_id: nativeId },
        assistant(nativeId, 'claude-fable-5-2'),
        // Claude Code 2.1.337+ runs 1M models under a 400k autocompact policy
        // window: `getContextUsage()` reports 400k while `result.modelUsage`
        // reports the 1M hard limit.
        result(nativeId, { 'claude-fable-5-2[1m]': modelUsageEntry(1_000_000, 'claude-fable-5-2') }),
      ],
      {
        getContextUsage: async () => ({ rawMaxTokens: 400_000, maxTokens: 400_000 }),
      },
    );

    const totals = tokenBudgets(sent).map((budget) => budget.total);
    assert.ok(totals.length > 0);
    assert.equal(totals.at(-1), 400_000);
    assert.ok(!totals.includes(1_000_000), `expected result.modelUsage 1M never to appear, got ${JSON.stringify(totals)}`);

    const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'claude-context-window-400k-'));
    const transcriptPath = path.join(tempDirectory, `${nativeId}.jsonl`);
    try {
      await writeFile(transcriptPath, `${JSON.stringify({ type: 'assistant', message: { model: 'claude-fable-5-2', usage } })}\n`);
      const service = createProviderTokenUsageService({
        getSessionById: () => ({
          session_id: 'app-autocompact-400k',
          provider: 'claude',
          provider_session_id: nativeId,
          jsonl_path: transcriptPath,
        }) as never,
        isProviderSessionSuperseded: () => false,
      });

      const reloaded = await service.getSessionTokenUsage('app-autocompact-400k');
      assert.equal(reloaded.total, 400_000);
    } finally {
      await rm(tempDirectory, { recursive: true, force: true });
    }

    const resumed = await runScripted(
      'app-autocompact-400k',
      [
        { type: 'system', subtype: 'init', session_id: nativeId },
        assistant(nativeId, 'claude-fable-5-2'),
        result(nativeId, { 'claude-fable-5-2[1m]': modelUsageEntry(1_000_000, 'claude-fable-5-2') }),
      ],
      {
        resumeProviderSessionId: nativeId,
        getContextUsage: async () => ({ rawMaxTokens: 400_000, maxTokens: 400_000 }),
      },
    );
    assert.deepEqual(tokenBudgets(resumed).map((budget) => budget.total), [400_000]);
  });
});

test('a late getContextUsage answer corrects the live budget and blocks result.modelUsage from overwriting it', async () => {
  await withContextWindowEnv(undefined, async () => {
    const nativeId = 'native-late-measure';
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-context-window-late-'));
    const sent: NormalizedMessage[] = [];
    const writer = { send: (message: NormalizedMessage) => { sent.push(message); }, userId: null };
    const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });

    let releaseContextUsage!: (value: unknown) => void;
    const usageDeferred = new Promise<unknown>((resolve) => { releaseContextUsage = resolve; });
    let releaseResult!: () => void;
    const resultGate = new Promise<void>((resolve) => { releaseResult = resolve; });

    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => undefined,
      getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
      normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
      isProviderInstalled: async () => true,
      createQuery: ({ prompt }) => {
        void (async () => { for await (const _message of prompt) { /* read */ } })();
        const iterator = (async function* () {
          yield { type: 'system', subtype: 'init', session_id: nativeId };
          yield assistant(nativeId, 'claude-fable-5-2');
          await new Promise((resolve) => setImmediate(resolve));
          releaseContextUsage({ rawMaxTokens: 400_000, maxTokens: 400_000 });
          await resultGate;
          yield result(nativeId, { 'claude-fable-5-2[1m]': modelUsageEntry(1_000_000, 'claude-fable-5-2') });
        })();
        return Object.assign(iterator, {
          interrupt: async () => {},
          getContextUsage: async () => {
            const answer = await usageDeferred;
            setImmediate(releaseResult);
            return answer;
          },
        }) as never;
      },
    };

    try {
      await queryClaudeSDK('hello', { sessionId: 'app-late-measure', cwd }, writer as never, context);
      assert.deepEqual(tokenBudgets(sent).map((budget) => budget.total), [160_000, 400_000]);
    } finally {
      await rm(cwd, { recursive: true, force: true });
    }
  });
});

test('a failing getContextUsage falls back cleanly to result.modelUsage', async () => {
  await withContextWindowEnv(undefined, async () => {
    const nativeId = 'native-measure-fails';
    const sent = await runScripted(
      'app-measure-fails',
      [
        { type: 'system', subtype: 'init', session_id: nativeId },
        assistant(nativeId, 'claude-fable-5-2'),
        result(nativeId, { 'claude-fable-5-2[1m]': modelUsageEntry(1_000_000, 'claude-fable-5-2') }),
      ],
      {
        getContextUsage: async () => { throw new Error('control request unsupported'); },
      },
    );

    assert.equal(tokenBudgets(sent).at(-1)!.total, 1_000_000);
  });
});

test('a held process keeps 400k across turns and re-measures after setModel', async () => {
  await withContextWindowEnv(undefined, async () => {
    const appSessionId = 'app-held-window';
    const nativeId = 'native-held-window';
    const cwd = await mkdtemp(path.join(os.tmpdir(), 'claude-context-window-held-'));
    const sessions = new ClaudeSessionsProvider({ getLiveRunStartTime: () => null });

    let activeModel = 'fable';
    let contextUsageCalls = 0;
    const queue: Array<Emitted | null> = [];
    let wake: (() => void) | null = null;
    const push = (frame: Emitted | null) => {
      queue.push(frame);
      wake?.();
    };
    const promptsReceived: unknown[] = [];
    let promptWaiter: (() => void) | null = null;
    const waitForPromptCount = (count: number) => new Promise<void>((resolve, reject) => {
      if (promptsReceived.length >= count) { resolve(); return; }
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for prompt #${count}`)), 5_000);
      promptWaiter = () => {
        if (promptsReceived.length >= count) {
          clearTimeout(timer);
          promptWaiter = null;
          resolve();
        }
      };
    });

    const context: ProviderRuntimeContext = {
      resolveProviderSessionId: () => null,
      resolveResumeModel: async () => undefined,
      getProviderModels: async () => CLAUDE_PREDEFINED_MODELS as never,
      normalizeMessage: (raw, sessionId) => sessions.normalizeMessage(raw, sessionId),
      isProviderInstalled: async () => true,
      createQuery: ({ prompt }) => {
        void (async () => {
          for await (const message of prompt) {
            promptsReceived.push(message);
            promptWaiter?.();
          }
          push(null);
        })();
        const iterator = (async function* () {
          for (;;) {
            if (queue.length === 0) {
              await new Promise<void>((resolve) => { wake = resolve; });
              wake = null;
              continue;
            }
            const next = queue.shift();
            if (next === null || next === undefined) return;
            yield next;
          }
        })();
        return Object.assign(iterator, {
          interrupt: async () => {},
          setModel: async (model?: string) => {
            if (model) activeModel = model;
          },
          setPermissionMode: async () => {},
          applyFlagSettings: async () => {},
          getContextUsage: async () => {
            contextUsageCalls += 1;
            const windowSize = activeModel === 'haiku' ? 200_000 : 400_000;
            return { rawMaxTokens: windowSize, maxTokens: windowSize };
          },
        }) as never;
      },
    };

    const turn1Sent: NormalizedMessage[] = [];
    const turn2Sent: NormalizedMessage[] = [];
    const turn3Sent: NormalizedMessage[] = [];

    try {
      const turn1 = queryClaudeSDK(
        'turn 1',
        { sessionId: appSessionId, cwd, model: 'fable', residentBetweenTurns: true },
        { send: (message: NormalizedMessage) => { turn1Sent.push(message); }, userId: null } as never,
        context,
      );
      await waitForPromptCount(1);
      push({ type: 'system', subtype: 'init', session_id: nativeId });
      await new Promise((resolve) => setImmediate(resolve));
      push(assistant(nativeId, 'claude-fable-5-2'));
      push(result(nativeId, { 'claude-fable-5-2[1m]': modelUsageEntry(1_000_000, 'claude-fable-5-2') }));
      await turn1;

      assert.deepEqual(tokenBudgets(turn1Sent).map((b) => b.total), [400_000]);
      assert.equal(contextUsageCalls, 1);

      const turn2 = queryClaudeSDK(
        'turn 2',
        { sessionId: appSessionId, cwd, model: 'fable', residentBetweenTurns: true },
        { send: (message: NormalizedMessage) => { turn2Sent.push(message); }, userId: null } as never,
        context,
      );
      await waitForPromptCount(2);
      push({ type: 'system', subtype: 'init', session_id: nativeId });
      push(assistant(nativeId, 'claude-fable-5-2'));
      push(result(nativeId, { 'claude-fable-5-2[1m]': modelUsageEntry(1_000_000, 'claude-fable-5-2') }));
      await turn2;

      assert.deepEqual(tokenBudgets(turn2Sent).map((b) => b.total), [400_000]);
      assert.equal(contextUsageCalls, 1);

      const turn3 = queryClaudeSDK(
        'turn 3',
        { sessionId: appSessionId, cwd, model: 'haiku', residentBetweenTurns: true },
        { send: (message: NormalizedMessage) => { turn3Sent.push(message); }, userId: null } as never,
        context,
      );
      await waitForPromptCount(3);
      push({ type: 'system', subtype: 'init', session_id: nativeId });
      await new Promise((resolve) => setImmediate(resolve));
      push(assistant(nativeId, 'claude-haiku-5-5'));
      push(result(nativeId, {
        'claude-fable-5-2[1m]': modelUsageEntry(1_000_000, 'claude-fable-5-2'),
        'claude-haiku-5-5': modelUsageEntry(200_000, 'claude-haiku-5-5'),
      }));
      await turn3;

      assert.deepEqual(tokenBudgets(turn3Sent).map((b) => b.total), [200_000]);
      assert.equal(contextUsageCalls, 2);
    } finally {
      await abortClaudeSDKSession(appSessionId);
      await rm(cwd, { recursive: true, force: true });
    }
  });
});
