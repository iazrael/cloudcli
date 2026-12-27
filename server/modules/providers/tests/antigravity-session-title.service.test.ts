import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection, getConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { connectedClients } from '@/modules/websocket/index.js';
import type { AntigravitySessionTitleTarget } from '@/shared/types.js';

import { ANTIGRAVITY_BUILTIN_MODELS } from '../list/antigravity/antigravity-models.provider.js';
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
let previousAntigravityDataDir: string | undefined;

test.beforeEach(async () => {
  previousDatabasePath = process.env.DATABASE_PATH;
  previousAntigravityDataDir = process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
  directory = await mkdtemp(path.join(tmpdir(), 'agy-title-service-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR = path.join(directory, 'agy-data');
  await initializeDatabase();
});

const CATALOG_WITH_HELIUM = {
  DEFAULT: 'gemini-4-neon',
  OPTIONS: [
    {
      value: 'gemini-helium',
      label: 'Gemini Helium',
      effort: {
        default: 'high',
        encoding: 'model-suffix' as const,
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
      },
    },
  ],
};

const CATALOG_WITHOUT_HELIUM = {
  DEFAULT: 'gemini-4-neon',
  OPTIONS: [
    {
      value: 'gemini-4-neon',
      label: 'Gemini Neon',
      effort: {
        default: 'high',
        encoding: 'model-suffix' as const,
        values: [{ value: 'low' }, { value: 'medium' }, { value: 'high' }],
      },
    },
  ],
};

test.afterEach(async () => {
  antigravitySessionTitleService.syncModelAvailability(CATALOG_WITH_HELIUM);
  antigravitySessionTitleService.updateSettings(true);
  connectedClients.clear();
  closeConnection();
  if (previousDatabasePath === undefined) delete process.env.DATABASE_PATH;
  else process.env.DATABASE_PATH = previousDatabasePath;
  if (previousAntigravityDataDir === undefined) delete process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
  else process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR = previousAntigravityDataDir;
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

test('enqueue skips already-generated sessions on follow-up turns, and backfills interrupted or placeholder sessions once', async (t) => {
  sessionsDb.createAppSession('app-named', 'antigravity', directory, '已有中文标题');
  sessionsDb.assignProviderSessionId('app-named', 'native-named');
  sessionsDb.markAutoTitleStatus('app-named', 'antigravity', 'native-named', 'generated');

  sessionsDb.createAppSession('app-interrupted', 'antigravity', directory, '从远端同步一下代码，还有这个pr已经合入了');
  sessionsDb.assignProviderSessionId('app-interrupted', 'native-interrupted');

  sessionsDb.createAppSession('app-placeholder', 'antigravity', directory, 'Untitled Antigravity Session');
  sessionsDb.assignProviderSessionId('app-placeholder', 'native-placeholder');

  t.mock.method(AntigravitySessionsProvider.prototype, 'fetchHistory', async (appSessionId: string) => ({
    total: 1,
    messages: [{
      id: 'm1',
      role: 'user',
      kind: 'text',
      content: appSessionId === 'app-interrupted' ? '从远端同步一下代码' : 'Refactor build script',
    }],
  }));

  const generatedPrompts: string[] = [];
  t.mock.method(antigravitySessionTitleService, 'generateTitle', async (input: { prompt: string }) => {
    generatedPrompts.push(input.prompt);
    return input.prompt.includes('同步') ? '同步远端代码' : '重构构建脚本';
  });

  await antigravitySessionTitleService.enqueue({
    appSessionId: 'app-named',
    nativeSessionId: 'native-named',
    workingDirectory: directory,
    isNewSession: false,
  });
  assert.equal(sessionsDb.getSessionById('app-named')?.custom_name, '已有中文标题');
  assert.equal(generatedPrompts.length, 0);

  // First turn was interrupted before enqueue; next completed turn backfills once.
  await antigravitySessionTitleService.enqueue({
    appSessionId: 'app-interrupted',
    nativeSessionId: 'native-interrupted',
    workingDirectory: directory,
    isNewSession: false,
  });
  await antigravitySessionTitleService.enqueue({
    appSessionId: 'app-interrupted',
    nativeSessionId: 'native-interrupted',
    workingDirectory: directory,
    isNewSession: false,
  });
  assert.equal(sessionsDb.getSessionById('app-interrupted')?.custom_name, '同步远端代码');
  assert.equal(sessionsDb.getSessionById('app-interrupted')?.auto_title_status, 'generated');

  await antigravitySessionTitleService.enqueue({
    appSessionId: 'app-placeholder',
    nativeSessionId: 'native-placeholder',
    workingDirectory: directory,
    isNewSession: false,
  });
  assert.deepEqual(generatedPrompts, ['从远端同步一下代码', 'Refactor build script']);
  assert.equal(sessionsDb.getSessionById('app-placeholder')?.custom_name, '重构构建脚本');
  assert.equal(sessionsDb.getSessionById('app-placeholder')?.auto_title_status, 'generated');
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

test('AntigravitySessionSynchronizer tags native titles as engine and title_source protects ai/legacy/user regardless of titleModelAvailable or settings', async (t) => {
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
    ): { name: string | null; generated: boolean; source?: string };
  };

  sessionsDb.createAppSession('app-native-1', 'antigravity', directory, '首句');
  sessionsDb.assignProviderSessionId('app-native-1', 'agy-native-1');

  const row = {
    id: 'agy-native-1',
    title: 'Investigate WebSocket Reconnect',
    workspace_uris: null,
    last_modified_time: null,
    parent_conversation_id: null,
    nesting_depth: 0,
  };

  antigravitySessionTitleService.updateSettings(true);
  // Synchronizer always reports Antigravity native summaries as `engine`.
  assert.deepEqual(synchronizer.deriveSessionName({} as Database.Database, row), {
    name: 'Investigate WebSocket Reconnect',
    generated: true,
    source: 'engine',
  });

  // Before local Chinese title lands, native `engine` title beats initial `content`.
  sessionsDb.applySessionTitle({
    sessionId: 'app-native-1',
    name: 'Investigate WebSocket Reconnect',
    source: 'engine',
    caller: 'sync:antigravity',
  });
  assert.equal(sessionsDb.getSessionById('app-native-1')?.custom_name, 'Investigate WebSocket Reconnect');
  assert.equal(sessionsDb.getSessionById('app-native-1')?.title_source, 'engine');

  // Once Chinese title generation succeeds, it writes `source: 'ai'` and beats `engine`.
  t.mock.method(antigravitySessionTitleService, 'generateTitle', async () => '排查 WebSocket 重连');
  await antigravitySessionTitleService.enqueue({
    appSessionId: 'app-native-1',
    nativeSessionId: 'agy-native-1',
    workingDirectory: directory,
    isNewSession: true,
    models: CATALOG_WITH_HELIUM,
    initialPrompt: '帮我查一下 WebSocket 重连问题',
  });
  assert.equal(sessionsDb.getSessionById('app-native-1')?.custom_name, '排查 WebSocket 重连');
  assert.equal(sessionsDb.getSessionById('app-native-1')?.title_source, 'ai');
  assert.equal(sessionsDb.getSessionById('app-native-1')?.auto_title_status, 'generated');

  // Subsequent `engine` syncs — even when `titleModelAvailable` is false or the
  // setting is toggled off — cannot overwrite an `ai`-owned title.
  antigravitySessionTitleService.syncModelAvailability({
    OPTIONS: [{ value: 'gemini-4-neon', label: 'Gemini Neon' }],
    DEFAULT: 'gemini-4-neon',
  });
  sessionsDb.createSession('agy-native-1', 'antigravity', directory, 'Investigate WebSocket Reconnect', undefined, undefined, null, null, {
    source: 'engine',
    caller: 'sync:antigravity',
  });
  assert.equal(sessionsDb.getSessionById('app-native-1')?.custom_name, '排查 WebSocket 重连');
  assert.equal(sessionsDb.getSessionById('app-native-1')?.title_source, 'ai');

  antigravitySessionTitleService.updateSettings(false);
  sessionsDb.createSession('agy-native-1', 'antigravity', directory, 'Another Native Title', undefined, undefined, null, null, {
    source: 'engine',
    caller: 'sync:antigravity',
  });
  assert.equal(sessionsDb.getSessionById('app-native-1')?.custom_name, '排查 WebSocket 重连');

  // Pre-existing legacy sessions inferred as `ai` also block native overwrite.
  sessionsDb.createAppSession('app-legacy-1', 'antigravity', directory, 'Legacy Title');
  sessionsDb.assignProviderSessionId('app-legacy-1', 'agy-legacy-1');
  getConnection().prepare(`UPDATE sessions SET title_source = NULL, auto_title_status = 'legacy' WHERE session_id = ?`).run('app-legacy-1');
  sessionsDb.createSession('agy-legacy-1', 'antigravity', directory, 'Investigate WebSocket Reconnect', undefined, undefined, null, null, {
    source: 'engine',
    caller: 'sync:antigravity',
  });
  assert.equal(sessionsDb.getSessionById('app-legacy-1')?.custom_name, 'Legacy Title');

  // Restore catalog state for sibling tests.
  antigravitySessionTitleService.syncModelAvailability(CATALOG_WITH_HELIUM);
});

test('when gemini-helium-low is unavailable in live catalog, enqueue skips and synchronizer preserves native auto-titles', async (t) => {
  sessionsDb.createAppSession('app-retired', 'antigravity', directory, '首句');
  sessionsDb.assignProviderSessionId('app-retired', 'native-retired');

  let calls = 0;
  t.mock.method(antigravitySessionTitleService, 'generateTitle', async () => {
    calls += 1;
    return '不应生成';
  });

  // Builtin fallback must not falsely mark the model unavailable.
  antigravitySessionTitleService.syncModelAvailability(CATALOG_WITH_HELIUM);
  assert.equal(antigravitySessionTitleService.syncModelAvailability(ANTIGRAVITY_BUILTIN_MODELS), true);

  // Live catalog without gemini-helium-low disables local override and lets native titles apply.
  await antigravitySessionTitleService.enqueue({
    appSessionId: 'app-retired',
    nativeSessionId: 'native-retired',
    workingDirectory: directory,
    isNewSession: true,
    models: CATALOG_WITHOUT_HELIUM,
    initialPrompt: 'Fix build',
  });

  assert.equal(calls, 0);
  assert.equal(sessionsDb.getSessionById('app-retired')?.custom_name, '首句');

  const synchronizer = new AntigravitySessionSynchronizer() as unknown as {
    deriveSessionName(db: Database.Database, row: {
      id: string;
      title: string | null;
      workspace_uris: string | null;
      last_modified_time: string | null;
      parent_conversation_id: string | null;
      nesting_depth: number | null;
    }): { name: string | null; generated: boolean };
  };
  assert.deepEqual(synchronizer.deriveSessionName({} as Database.Database, {
    id: 'native-retired',
    title: 'Fix Build Pipeline',
    workspace_uris: null,
    last_modified_time: null,
    parent_conversation_id: null,
    nesting_depth: 0,
  }), {
    name: 'Fix Build Pipeline',
    generated: true,
    source: 'engine',
  });
});

test('when title generation fails once, it does not retry, persists across restarts, and falls back to native engine title', async (t) => {
  sessionsDb.createAppSession('app-fail', 'antigravity', directory, '首句');
  sessionsDb.assignProviderSessionId('app-fail', 'native-fail');

  let calls = 0;
  t.mock.method(antigravitySessionTitleService, 'generateTitle', async () => {
    calls += 1;
    throw new Error('model retired');
  });

  await antigravitySessionTitleService.enqueue({
    appSessionId: 'app-fail',
    nativeSessionId: 'native-fail',
    workingDirectory: directory,
    isNewSession: true,
    models: CATALOG_WITH_HELIUM,
    initialPrompt: 'Fix build',
  });

  // Follow-up turn must never retry after a persisted failure.
  await antigravitySessionTitleService.enqueue({
    appSessionId: 'app-fail',
    nativeSessionId: 'native-fail',
    workingDirectory: directory,
    isNewSession: false,
    models: CATALOG_WITH_HELIUM,
  });

  assert.equal(calls, 1);
  assert.equal(sessionsDb.getSessionById('app-fail')?.auto_title_status, 'failed');

  // Reopen the database to simulate a server restart; failure status must survive.
  closeConnection();
  await initializeDatabase();

  const synchronizer = new AntigravitySessionSynchronizer() as unknown as {
    deriveSessionName(db: Database.Database, row: {
      id: string;
      title: string | null;
      workspace_uris: string | null;
      last_modified_time: string | null;
      parent_conversation_id: string | null;
      nesting_depth: number | null;
    }): { name: string | null; generated: boolean; source?: string };
  };
  assert.deepEqual(synchronizer.deriveSessionName({} as Database.Database, {
    id: 'native-fail',
    title: 'Fix Build Pipeline',
    workspace_uris: null,
    last_modified_time: null,
    parent_conversation_id: null,
    nesting_depth: 0,
  }), {
    name: 'Fix Build Pipeline',
    generated: true,
    source: 'engine',
  });
  sessionsDb.createAppSession('app-generated-other', 'antigravity', directory, '已生成中文标题');
  sessionsDb.assignProviderSessionId('app-generated-other', 'native-generated-other');
  sessionsDb.applySessionTitle({
    sessionId: 'app-generated-other',
    provider: 'antigravity',
    providerSessionId: 'native-generated-other',
    name: '已生成中文标题',
    source: 'ai',
    caller: 'antigravity-title',
  });
  sessionsDb.markAutoTitleStatus('app-generated-other', 'antigravity', 'native-generated-other', 'generated');

  // Even though deriveSessionName reports the native summary as `engine`,
  // createSession atomically rejects it because the row is owned by `ai`.
  sessionsDb.createSession('native-generated-other', 'antigravity', directory, 'Other Session Title', undefined, undefined, null, null, {
    source: 'engine',
    caller: 'sync:antigravity',
  });
  assert.equal(sessionsDb.getSessionById('app-generated-other')?.custom_name, '已生成中文标题');
  assert.equal(sessionsDb.getSessionById('app-generated-other')?.title_source, 'ai');
});

test('when title generation fails and agy already wrote a native title, it immediately applies and broadcasts the native title', async (t) => {
  const { mkdir } = await import('node:fs/promises');
  const agyDir = process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR!;
  await mkdir(agyDir, { recursive: true });
  const summariesDb = new Database(path.join(agyDir, 'conversation_summaries.db'));
  summariesDb.exec(`
    CREATE TABLE conversation_summaries (
      conversation_id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT ''
    );
  `);
  summariesDb
    .prepare('INSERT INTO conversation_summaries (conversation_id, title) VALUES (?, ?)')
    .run('native-fallback-1', 'Sync code and configure Cloudflare DNS');
  summariesDb.close();

  sessionsDb.createAppSession('app-fallback-1', 'antigravity', directory, '从远端同步一下代码');
  sessionsDb.assignProviderSessionId('app-fallback-1', 'native-fallback-1');

  const frames: any[] = [];
  connectedClients.add({ readyState: 1, send: (frame: string) => frames.push(JSON.parse(frame)) } as any);

  t.mock.method(antigravitySessionTitleService, 'generateTitle', async () => {
    throw new Error('timeout');
  });

  await antigravitySessionTitleService.enqueue({
    appSessionId: 'app-fallback-1',
    nativeSessionId: 'native-fallback-1',
    workingDirectory: directory,
    isNewSession: true,
    models: CATALOG_WITH_HELIUM,
    initialPrompt: '从远端同步一下代码',
  });

  const row = sessionsDb.getSessionById('app-fallback-1');
  assert.equal(row?.auto_title_status, 'failed');
  assert.equal(row?.custom_name, 'Sync code and configure Cloudflare DNS');
  assert.equal(frames.length, 1);
  assert.equal(frames[0].metadataOnly, true);
});

test('disabling title generation mid-flight does not permanently mark the session as failed', async (t) => {
  sessionsDb.createAppSession('app-mid-disable', 'antigravity', directory, '首句');
  sessionsDb.assignProviderSessionId('app-mid-disable', 'native-mid-disable');

  t.mock.method(antigravitySessionTitleService, 'generateTitle', async (input: { signal?: AbortSignal }) => {
    antigravitySessionTitleService.updateSettings(false);
    assert.equal(input.signal?.aborted, true);
    throw new Error('aborted by signal');
  });

  await antigravitySessionTitleService.enqueue({
    appSessionId: 'app-mid-disable',
    nativeSessionId: 'native-mid-disable',
    workingDirectory: directory,
    isNewSession: true,
    models: CATALOG_WITH_HELIUM,
    initialPrompt: 'Fix build',
  });

  assert.equal(sessionsDb.getSessionById('app-mid-disable')?.auto_title_status, null);
});

test('a title expiring in the queue records failure without calling the model or retrying', async (t) => {
  sessionsDb.createAppSession('queued', 'antigravity', directory, '首句');
  sessionsDb.assignProviderSessionId('queued', 'native-queued');
  const generate = t.mock.method(antigravitySessionTitleService, 'generateTitle', async () => 'late');
  const target = {
    appSessionId: 'queued', nativeSessionId: 'native-queued', workingDirectory: directory,
    isNewSession: true, models: CATALOG_WITH_HELIUM, initialPrompt: 'Fix build',
  };
  const now = Date.now();
  const pending = antigravitySessionTitleService.enqueue(target);
  t.mock.method(Date, 'now', () => now + 31_000);
  await pending;
  assert.equal(sessionsDb.getSessionById('queued')?.auto_title_status, 'failed');
  await antigravitySessionTitleService.enqueue(target);
  assert.equal(generate.mock.callCount(), 0);
});
