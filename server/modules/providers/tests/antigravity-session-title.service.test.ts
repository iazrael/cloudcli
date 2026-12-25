import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import type Database from 'better-sqlite3';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { connectedClients } from '@/modules/websocket/index.js';
import type { AntigravitySessionTitleTarget } from '@/shared/types.js';

import {
  ANTIGRAVITY_TITLE_EFFORT,
  ANTIGRAVITY_TITLE_MODEL,
  generateAntigravitySessionTitle,
} from '../list/antigravity/antigravity-session-title.js';
import { AntigravitySessionSynchronizer } from '../list/antigravity/antigravity-session-synchronizer.provider.js';
import { AntigravitySessionsProvider } from '../list/antigravity/antigravity-sessions.provider.js';
import { antigravitySessionTitleService } from '../services/antigravity-session-title.service.js';
import type { EphemeralAgentPromptRequest } from '../services/ephemeral-structured-prompt.service.js';

let directory: string;
let previousDatabasePath: string | undefined;

test.beforeEach(async () => {
  previousDatabasePath = process.env.DATABASE_PATH;
  directory = await mkdtemp(path.join(tmpdir(), 'agy-title-service-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
});

test.afterEach(async () => {
  antigravitySessionTitleService.updateSettings(true);
  connectedClients.clear();
  closeConnection();
  if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = previousDatabasePath;
  await rm(directory, { recursive: true, force: true });
});

test('generateAntigravitySessionTitle calls antigravity ephemeral runner with gemini-helium-low and parses Chinese JSON', async () => {
  const requests: EphemeralAgentPromptRequest[] = [];
  const title = await generateAntigravitySessionTitle(
    {
      prompt: 'Fix websocket reconnect loop on mobile safari',
      projectPath: directory,
      signal: new AbortController().signal,
    },
    {
      runPrompt: async (req) => {
        requests.push(req);
        return {
          text: '```json\n{"title":"修复移动端重连循环。"}\n```',
          provider: 'antigravity',
          mode: 'antigravity-oneshot',
        };
      },
    },
  );

  assert.equal(title, '修复移动端重连循环');
  assert.equal(requests.length, 1);
  assert.equal(requests[0].provider, 'antigravity');
  assert.equal(requests[0].model, ANTIGRAVITY_TITLE_MODEL);
  assert.equal(requests[0].effort, ANTIGRAVITY_TITLE_EFFORT);
  assert.match(requests[0].systemPrompt, /简体中文/);
});

test('generateAntigravitySessionTitle rejects invalid JSON, markdown, placeholders, and aborted signals', async () => {
  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => generateAntigravitySessionTitle(
      { prompt: '排查超时', projectPath: directory, signal: aborted.signal },
      { runPrompt: async () => ({ text: '{"title":"不应调用"}', provider: 'antigravity', mode: 'antigravity-oneshot' }) },
    ),
    (error: any) => error?.code === 'ANTIGRAVITY_TITLE_CANCELLED',
  );

  for (const badOutput of [
    '{broken json',
    '{"title":""}',
    '{"title":"**粗体标题**"}',
    '{"title":"Untitled Antigravity Session"}',
  ]) {
    await assert.rejects(
      () => generateAntigravitySessionTitle(
        { prompt: '排查超时', projectPath: directory, signal: new AbortController().signal },
        { runPrompt: async () => ({ text: badOutput, provider: 'antigravity', mode: 'antigravity-oneshot' }) },
      ),
      (error: any) => error?.code === 'ANTIGRAVITY_TITLE_OUTPUT',
    );
  }
});

test('enqueue generates Chinese title for new session, deduplicates concurrent calls, and broadcasts metadataOnly', async (t) => {
  sessionsDb.createAppSession('app-1', 'antigravity', directory, 'Fix login timeout');
  sessionsDb.assignProviderSessionId('app-1', 'native-1');
  const before = sessionsDb.getSessionById('app-1')!;
  const frames: any[] = [];
  connectedClients.add({ readyState: 1, send: (frame: string) => frames.push(JSON.parse(frame)) } as any);

  let calls = 0;
  t.mock.method(antigravitySessionTitleService, 'generateTitle', async (input: { model?: string; effort?: string }) => {
    calls += 1;
    assert.equal(input.model, 'gemini-helium-low');
    assert.equal(input.effort, 'low');
    return '排查登录超时问题';
  });

  const target: AntigravitySessionTitleTarget = {
    appSessionId: 'app-1',
    nativeSessionId: 'native-1',
    workingDirectory: directory,
    isNewSession: true,
    initialPrompt: 'Fix login timeout',
  };

  await Promise.all([
    antigravitySessionTitleService.enqueue(target),
    antigravitySessionTitleService.enqueue(target),
  ]);

  assert.equal(calls, 1);
  assert.equal(sessionsDb.getSessionById('app-1')?.custom_name, '排查登录超时问题');
  assert.equal(sessionsDb.getSessionById('app-1')?.updated_at, before.updated_at);
  assert.equal(frames.length, 1);
  assert.equal(frames[0].metadataOnly, true);
});

test('enqueue skips existing named sessions on follow-up turns, but backfills placeholder titles from history', async (t) => {
  sessionsDb.createAppSession('app-named', 'antigravity', directory, '已有中文标题');
  sessionsDb.assignProviderSessionId('app-named', 'native-named');

  sessionsDb.createAppSession('app-placeholder', 'antigravity', directory, 'Untitled Antigravity Session');
  sessionsDb.assignProviderSessionId('app-placeholder', 'native-placeholder');

  t.mock.method(AntigravitySessionsProvider.prototype, 'fetchHistory', async () => ({
    total: 1,
    messages: [{ id: 'm1', role: 'user', kind: 'text', content: 'Refactor build script' }],
  }));

  const generatedPrompts: string[] = [];
  t.mock.method(antigravitySessionTitleService, 'generateTitle', async (input: { prompt: string }) => {
    generatedPrompts.push(input.prompt);
    return '重构构建脚本';
  });

  await antigravitySessionTitleService.enqueue({
    appSessionId: 'app-named',
    nativeSessionId: 'native-named',
    workingDirectory: directory,
    isNewSession: false,
  });
  assert.equal(sessionsDb.getSessionById('app-named')?.custom_name, '已有中文标题');
  assert.equal(generatedPrompts.length, 0);

  await antigravitySessionTitleService.enqueue({
    appSessionId: 'app-placeholder',
    nativeSessionId: 'native-placeholder',
    workingDirectory: directory,
    isNewSession: false,
  });
  assert.deepEqual(generatedPrompts, ['Refactor build script']);
  assert.equal(sessionsDb.getSessionById('app-placeholder')?.custom_name, '重构构建脚本');
});

test('enqueue respects name lock, archive, fork, and disabled settings', async (t) => {
  sessionsDb.createAppSession('app-locked', 'antigravity', directory, '用户手动名');
  sessionsDb.assignProviderSessionId('app-locked', 'native-locked');
  sessionsDb.updateSessionCustomName('app-locked', '用户手动名', { lockName: true });

  sessionsDb.createAppSession('app-archived', 'antigravity', directory, '首句');
  sessionsDb.assignProviderSessionId('app-archived', 'native-archived');
  sessionsDb.updateSessionIsArchived('app-archived', true);

  sessionsDb.createAppSession('app-off', 'antigravity', directory, '首句');
  sessionsDb.assignProviderSessionId('app-off', 'native-off');

  let calls = 0;
  t.mock.method(antigravitySessionTitleService, 'generateTitle', async () => {
    calls += 1;
    return '不应写入';
  });

  await antigravitySessionTitleService.enqueue({
    appSessionId: 'app-locked',
    nativeSessionId: 'native-locked',
    workingDirectory: directory,
    isNewSession: true,
    initialPrompt: 'test',
  });
  await antigravitySessionTitleService.enqueue({
    appSessionId: 'app-archived',
    nativeSessionId: 'native-archived',
    workingDirectory: directory,
    isNewSession: true,
    initialPrompt: 'test',
  });

  antigravitySessionTitleService.updateSettings(false);
  await antigravitySessionTitleService.enqueue({
    appSessionId: 'app-off',
    nativeSessionId: 'native-off',
    workingDirectory: directory,
    isNewSession: true,
    initialPrompt: 'test',
  });

  assert.equal(calls, 0);
  assert.equal(sessionsDb.getSessionById('app-locked')?.custom_name, '用户手动名');
  assert.equal(sessionsDb.getSessionById('app-off')?.custom_name, '首句');
});

test('AntigravitySessionSynchronizer downgrades native title to fallback-only when local title generator is enabled', () => {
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

  const row = {
    id: 'agy-native-1',
    title: 'Investigate WebSocket Reconnect',
    workspace_uris: null,
    last_modified_time: null,
    parent_conversation_id: null,
    nesting_depth: 0,
  };

  antigravitySessionTitleService.updateSettings(true);
  assert.deepEqual(synchronizer.deriveSessionName({} as Database.Database, row), {
    name: 'Investigate WebSocket Reconnect',
    generated: false,
  });

  antigravitySessionTitleService.updateSettings(false);
  assert.deepEqual(synchronizer.deriveSessionName({} as Database.Database, row), {
    name: 'Investigate WebSocket Reconnect',
    generated: true,
  });
});
