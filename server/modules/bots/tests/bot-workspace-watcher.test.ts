import assert from 'node:assert/strict';
import fs, { mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  projectsDb,
} from '@/modules/database/index.js';

import { createBotMemoryManager } from '../bot-memory-manager.service.js';
import { createBotWorkspaceWatcher } from '../bot-workspace-watcher.service.js';
import { getBotAgentsFilePath, getBotMemoryFilePath, getBotStateFilePath } from '../bot-workspace.store.js';
import { createBotsRuntime } from '../bots-runtime.service.js';
import { botsService } from '../bots.service.js';

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 3_000,
  description = 'Condition',
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`${description} not met within ${timeoutMs}ms`);
}

test('BotWorkspaceWatcher emits debounced change notifications on AGENTS.md/MEMORY.md edits, ignores read-only .bot/STATE.md, and auto-attaches when .bot appears later', async (t) => {
  const watch = t.mock.method(fs, 'watch');
  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bot-watch-'));
  const events: Array<{ botId: string; reason: string }> = [];
  const watcher = createBotWorkspaceWatcher({
    debounceMs: 30,
    onChanged: (botId, reason) => {
      events.push({ botId, reason });
    },
  });

  try {
    // Initially `.bot/` does not exist yet — only root watcher attaches (to detect `.bot/` creation).
    watcher.watchBot('bot-watch-1', tempDir);

    // Root `MEMORY.md` edits must be ignored (Bot files live under `.bot/`).
    writeFileSync(path.join(tempDir, 'MEMORY.md'), '# Unrelated project doc\n', 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(events.length, 0, 'root MEMORY.md edits must not trigger Bot watcher');

    // Create `.bot/` after initial registration and then edit `.bot/AGENTS.md` and `.bot/STATE.md`.
    mkdirSync(path.join(tempDir, '.bot'), { recursive: true });
    // Observe actual registration so a delayed root event cannot race the edits.
    await waitForCondition(() => watch.mock.calls.some((call) =>
      call.arguments[0] === path.join(tempDir, '.bot') && call.result !== undefined,
    ));
    writeFileSync(getBotAgentsFilePath(tempDir), '# Persona updated\n', 'utf8');
    await waitForCondition(() => events.some((e) => e.reason === 'workspace_file:.bot/AGENTS.md'));

    writeFileSync(getBotStateFilePath(tempDir), '# Workbench\n\n## Active Goals\n- [ ] Goal 1\n', 'utf8');
    await new Promise((resolve) => setTimeout(resolve, 100));
    assert.equal(
      events.some((e) => e.reason === 'workspace_file:.bot/STATE.md'),
      false,
      '.bot/STATE.md is a read-only export and must not trigger watcher broadcasts',
    );
    assert.ok(events.every((e) => e.botId === 'bot-watch-1'));
  } finally {
    watcher.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('BotWorkspaceWatcher closes its handles when watched directories are deleted and re-attaches once they return', async (t) => {
  const watch = t.mock.method(fs, 'watch');
  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bot-watch-gone-'));
  const workspaceDir = path.join(tempDir, 'workspace');
  const botDir = path.join(workspaceDir, '.bot');
  mkdirSync(botDir, { recursive: true });
  const events: string[] = [];
  const watcher = createBotWorkspaceWatcher({
    debounceMs: 20,
    onChanged: (_botId, reason) => {
      events.push(reason);
    },
  });
  // Every close is observable as the FSWatcher's own `close` event.
  const closedPaths: string[] = [];
  const attached = (dirPath: string) =>
    watch.mock.calls.filter((call) => call.arguments[0] === dirPath && call.result !== undefined);
  const trackClose = (dirPath: string) =>
    attached(dirPath).at(-1)?.result?.once('close', () => closedPaths.push(dirPath));

  try {
    watcher.watchBot('bot-gone', workspaceDir);
    trackClose(botDir);

    await rm(botDir, { recursive: true, force: true });
    await waitForCondition(
      () => closedPaths.includes(botDir),
      3_000,
      '.bot watcher close after .bot directory deletion',
    );

    // The root watcher is still alive and picks the recreated `.bot/` up by itself.
    mkdirSync(botDir);
    await waitForCondition(
      () => attached(botDir).length === 2,
      3_000,
      '.bot watcher re-attachment after .bot directory recreation',
    );
    trackClose(botDir);
    trackClose(workspaceDir);

    closedPaths.length = 0;
    await rm(workspaceDir, { recursive: true, force: true });
    await waitForCondition(
      () => closedPaths.includes(workspaceDir) && closedPaths.includes(botDir),
      3_000,
      'workspace and .bot watcher close after workspace directory deletion',
    );

    mkdirSync(botDir, { recursive: true });
    watcher.watchBot('bot-gone', workspaceDir);
    events.length = 0;
    writeFileSync(getBotAgentsFilePath(workspaceDir), '# Persona restored\n', 'utf8');
    await waitForCondition(
      () => events.includes('workspace_file:.bot/AGENTS.md'),
      3_000,
      'AGENTS.md change notification after workspace directory recreation',
    );
  } finally {
    watcher.close();
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('P2: createBotsRuntime immediately watches newly created Bots before their first chat turn', async (t) => {
  const watch = t.mock.method(fs, 'watch');
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bot-watch-rt-'));
  const databasePath = path.join(tempDir, 'auth.db');
  const workspaceDir = path.join(tempDir, 'fresh-bot-ws');
  mkdirSync(workspaceDir, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();
  const createdProject = projectsDb.createProjectPath(workspaceDir, 'Fresh Bot WS');
  assert.ok(createdProject.project);

  const watchedEvents: Array<{ botId: string; reason: string }> = [];
  const watcher = createBotWorkspaceWatcher({
    debounceMs: 30,
    onChanged: (botId, reason) => {
      watchedEvents.push({ botId, reason });
    },
  });
  const memoryManager = createBotMemoryManager({ externalProviders: [] });
  const runtime = createBotsRuntime({
    isSessionBusy: () => false,
    abortSessionRun: async () => true,
    memoryManager,
    workspaceWatcher: watcher,
  });

  try {
    // Create a brand new Bot WITHOUT starting any chat turn.
    const bot = botsService.createBot({
      projectPath: createdProject.project.project_path,
      name: '新建即监听 Bot',
    });

    // Watcher must already be registered synchronously during createBot (before any chat turn).
    assert.ok(
      watch.mock.calls.some((call) => call.arguments[0] === path.join(bot.projectPath, '.bot') && call.result !== undefined),
      'expected .bot/ watcher to be attached immediately on createBot',
    );

    // Give macOS FSEvents CFRunLoop a brief tick under parallel test load before mutating AGENTS.md.
    await new Promise((resolve) => setTimeout(resolve, 60));

    // Directly edit `.bot/AGENTS.md` on disk -> watcher must already be active and fire immediately.
    writeFileSync(
      getBotAgentsFilePath(bot.projectPath),
      '# Persona updated after createBot\n',
      'utf8',
    );
    await waitForCondition(() => watchedEvents.some((e) => e.botId === bot.botId));
    assert.ok(watchedEvents.some((e) => e.botId === bot.botId));
  } finally {
    runtime.shutdown();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('P1 watcher integration: editing MEMORY.md on disk reconciles into ledger & backfills anchors without self-echo broadcast loops', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bot-watch-mem-'));
  const databasePath = path.join(tempDir, 'auth.db');
  const workspaceDir = path.join(tempDir, 'mem-sync-ws');
  mkdirSync(workspaceDir, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();
  const createdProject = projectsDb.createProjectPath(workspaceDir, 'Mem Sync WS');
  assert.ok(createdProject.project);

  const broadcasts: Array<{ botId: string; reason: string }> = [];
  const memoryManager = createBotMemoryManager({ externalProviders: [] });
  const runtime = createBotsRuntime({
    isSessionBusy: () => false,
    abortSessionRun: async () => true,
    memoryManager,
    watcherOptions: {
      debounceMs: 30,
      onBroadcast: (botId, reason) => {
        broadcasts.push({ botId, reason });
      },
    },
  });

  try {
    const bot = botsService.createBot({
      projectPath: createdProject.project.project_path,
      name: '文件监听对账 Bot',
    });
    await new Promise((resolve) => setTimeout(resolve, 60));

    const memoryPath = getBotMemoryFilePath(bot.projectPath);
    writeFileSync(
      memoryPath,
      [
        '# Memory — 文件监听对账 Bot',
        '',
        '## 用户偏好与习惯',
        '- 监听自动入账：单测必须先红后绿',
        '',
      ].join('\n'),
      'utf8',
    );

    // Wait for reconciliation to backfill `<!-- mem:... -->` on disk and emit the broadcast.
    await waitForCondition(() => fs.readFileSync(memoryPath, 'utf8').includes('<!-- mem:'));
    await waitForCondition(() => broadcasts.some((b) => b.botId === bot.botId && b.reason === 'workspace_file:.bot/MEMORY.md'));

    // Wait several debounce intervals to ensure the anchor-backfill write did NOT trigger an echo loop.
    await new Promise((resolve) => setTimeout(resolve, 160));
    const memoryBroadcasts = broadcasts.filter(
      (b) => b.botId === bot.botId && b.reason === 'workspace_file:.bot/MEMORY.md',
    );
    assert.equal(memoryBroadcasts.length, 1, 'anchor backfill write must not emit a duplicate self-echo broadcast');

    const records = await memoryManager.listRecords(bot.botId);
    assert.equal(records.total, 1);
    assert.match(records.records[0]?.content ?? '', /单测必须先红后绿/);
  } finally {
    runtime.shutdown();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
});

test('Review hardening (P1-3): read-path recall racing ahead of watcher debounce never swallows bots_changed broadcast', async () => {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bot-watch-race-'));
  const databasePath = path.join(tempDir, 'auth.db');
  const workspaceDir = path.join(tempDir, 'mem-race-ws');
  mkdirSync(workspaceDir, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();
  const createdProject = projectsDb.createProjectPath(workspaceDir, 'Mem Race WS');
  assert.ok(createdProject.project);

  const broadcasts: Array<{ botId: string; reason: string }> = [];
  const memoryManager = createBotMemoryManager({ externalProviders: [] });
  const runtime = createBotsRuntime({
    isSessionBusy: () => false,
    abortSessionRun: async () => true,
    memoryManager,
    watcherOptions: {
      debounceMs: 80,
      onBroadcast: (botId, reason) => {
        broadcasts.push({ botId, reason });
      },
    },
  });

  try {
    const bot = botsService.createBot({
      projectPath: createdProject.project.project_path,
      name: '并发广播不丢 Bot',
    });
    await new Promise((resolve) => setTimeout(resolve, 60));

    const memoryPath = getBotMemoryFilePath(bot.projectPath);
    writeFileSync(
      memoryPath,
      [
        '# Memory — 并发广播不丢 Bot',
        '',
        '## 用户偏好与习惯',
        '- 读路径抢先对账后 Watcher 仍须补发广播',
        '',
      ].join('\n'),
      'utf8',
    );

    // Immediately run `recall` BEFORE the 80ms watcher debounce expires!
    const hits = await memoryManager.recall({ botId: bot.botId, query: '抢先对账' });
    assert.equal(hits.length, 1);

    // When the watcher debounce fires afterwards, it MUST still emit the broadcast once!
    await waitForCondition(
      () => broadcasts.some((b) => b.botId === bot.botId && b.reason === 'workspace_file:.bot/MEMORY.md'),
      3_000,
    );
    await new Promise((resolve) => setTimeout(resolve, 180));
    const memoryBroadcasts = broadcasts.filter(
      (b) => b.botId === bot.botId && b.reason === 'workspace_file:.bot/MEMORY.md',
    );
    assert.equal(memoryBroadcasts.length, 1, 'watcher must emit exactly one broadcast even after read-path pre-reconcile');
  } finally {
    runtime.shutdown();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDir, { recursive: true, force: true });
  }
});
