import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  closeConnection,
  initializeDatabase,
  projectsDb,
} from '@/modules/database/index.js';
import type { BotEmbeddingProvider, BotExternalMemoryProvider, BotMemoryLedgerRecord } from '@/shared/types.js';

import { createBotMemoryManager } from '../bot-memory-manager.service.js';
import type { BotMemoryManager, RetainBotMemoryInput } from '../bot-memory-manager.service.js';
import {
  getBotEpisodeFilePath,
  getBotMemoryFilePath,
} from '../bot-workspace.store.js';
import { botsService } from '../bots.service.js';
import {
  chunkMarkdownDocument,
  createEnvEmbeddingProvider,
  createWorkspaceMarkdownIndex,
  getBotKnowledgeDirPath,
  getBotWorkspaceIndexDbPath,
} from '../markdown-hybrid-index.service.js';
import {
  createEnvQmdExternalMemoryProvider,
  createQmdExternalMemoryProvider,
  sanitizeQmdQueryText,
} from '../qmd-external-memory.provider.js';

type HybridTestEnv = {
  tempDir: string;
  projectPath: string;
};

async function withIsolatedHybridEnv(
  runTest: (env: HybridTestEnv) => void | Promise<void>,
): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const embeddingEnvKeys = [
    'CLOUDCLI_BOT_EMBEDDING_URL',
    'CLOUDCLI_BOT_EMBEDDING_MODEL',
    'CLOUDCLI_BOT_EMBEDDING_API_KEY',
    'CLOUDCLI_BOT_EMBEDDING_TIMEOUT_MS',
    'CLOUDCLI_BOT_EMBEDDING_MIN_COSINE',
    'CLOUDCLI_BOT_QMD_URL',
    'CLOUDCLI_BOT_QMD_API_KEY',
    'CLOUDCLI_BOT_QMD_COLLECTIONS',
    'CLOUDCLI_BOT_QMD_SEARCH_MODE',
    'CLOUDCLI_BOT_QMD_TIMEOUT_MS',
    'CLOUDCLI_BOT_QMD_SCORE_DISCOUNT',
  ] as const;
  const previousEmbeddingEnv = new Map<string, string | undefined>();
  for (const key of embeddingEnvKeys) {
    previousEmbeddingEnv.set(key, process.env[key]);
    delete process.env[key];
  }
  const tempDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bot-hybrid-'));
  const databasePath = path.join(tempDir, 'auth.db');
  const projectPath = path.join(tempDir, 'workspace');
  mkdirSync(projectPath, { recursive: true });

  closeConnection();
  process.env.DATABASE_PATH = databasePath;
  await initializeDatabase();

  const createdProject = projectsDb.createProjectPath(projectPath, 'Hybrid Memory Workspace');
  assert.ok(createdProject.project);

  try {
    await runTest({
      tempDir,
      projectPath: createdProject.project.project_path,
    });
  } finally {
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    for (const [key, value] of previousEmbeddingEnv.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
    await rm(tempDir, { recursive: true, force: true });
  }
}

test('chunkMarkdownDocument splits H1/H2/H3 sections cleanly and infers tier/category', () => {
  const chunks = chunkMarkdownDocument({
    relPath: 'MEMORY.md',
    mtimeMs: Date.UTC(2026, 11, 22, 10, 0, 0),
    markdown: [
      '# 长期记忆',
      '',
      '## 用户偏好与习惯',
      '- 偏好直接给结论，少说寒暄。',
      '',
      '## 关键决策与原则',
      '### 数据库迁移',
      '- 修改 schema.ts 时必须同步增量 migrations.ts。',
      '',
    ].join('\n'),
  });

  assert.equal(chunks.length, 2);
  assert.equal(chunks[0]?.tier, 'semantic');
  assert.equal(chunks[0]?.category, 'preference');
  assert.equal(chunks[0]?.headingPath, '长期记忆 > 用户偏好与习惯');
  assert.match(chunks[0]?.content ?? '', /直接给结论/);

  assert.equal(chunks[1]?.tier, 'semantic');
  assert.equal(chunks[1]?.category, 'decision');
  assert.equal(chunks[1]?.headingPath, '长期记忆 > 关键决策与原则 > 数据库迁移');
  assert.match(chunks[1]?.content ?? '', /migrations\.ts/);
});

test('workspace .bot/index.db supports zero-config FTS5 recall and full reconstruction after deletion', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const knowledgeDir = getBotKnowledgeDirPath(projectPath);
    const episodesDir = path.dirname(getBotEpisodeFilePath(projectPath, '2026-12-22'));
    mkdirSync(knowledgeDir, { recursive: true });
    mkdirSync(episodesDir, { recursive: true });

    writeFileSync(
      getBotMemoryFilePath(projectPath),
      [
        '# 长期记忆',
        '',
        '## 用户偏好与习惯',
        '- TypeScript 统一使用 4 空格缩进，禁止 any 类型。',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(knowledgeDir, 'deployment-guide.md'),
      [
        '# 部署手册',
        '',
        '## PM2 重启红线',
        '线上实例由 PM2 托管，Agent 严禁直接执行 pm2 restart 或 pnpm run deploy。',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      getBotEpisodeFilePath(projectPath, '2026-12-22'),
      [
        '# 中期记录 — 阿菲 (2026-12-22)',
        '',
        '## 14:30 · 对话空闲自动整理 (sess-1)',
        '完成单目录专属 Bot 工作区双向同步改造并验证通过。',
        '',
      ].join('\n'),
      'utf8',
    );

    const index = createWorkspaceMarkdownIndex({ embeddingProvider: null });
    try {
      const firstSync = await index.syncWorkspace(projectPath);
      assert.equal(firstSync.indexedFiles, 3);
      assert.equal(firstSync.totalChunks, 3);
      assert.equal(firstSync.embeddedChunks, 0);

      const indexDbPath = getBotWorkspaceIndexDbPath(projectPath);
      assert.equal(existsSync(indexDbPath), true);

      // Incremental re-sync skips unchanged files.
      const secondSync = await index.syncWorkspace(projectPath);
      assert.equal(secondSync.indexedFiles, 0);
      assert.equal(secondSync.totalChunks, 3);

      // FTS5 recall finds Chinese knowledge chunk cleanly.
      const hits = await index.recallWorkspace({
        projectPath,
        query: 'PM2 重启红线',
        limit: 5,
      });
      assert.ok(hits.length >= 1);
      assert.match(hits[0]?.content ?? '', /pm2 restart/);
      assert.match(hits[0]?.evidenceNote ?? '', /\.bot\/knowledge\/deployment-guide\.md/);

      // Deleting `.bot/index.db` transparently rebuilds from workspace Markdown on next recall.
      index.close(projectPath);
      unlinkSync(indexDbPath);
      assert.equal(existsSync(indexDbPath), false);

      const hitsAfterDelete = await index.recallWorkspace({
        projectPath,
        query: '双向同步改造',
        limit: 5,
      });
      assert.equal(existsSync(indexDbPath), true);
      assert.ok(hitsAfterDelete.length >= 1);
      assert.equal(hitsAfterDelete[0]?.tier, 'episodic');
      assert.match(hitsAfterDelete[0]?.content ?? '', /双向同步改造/);

      // Explicit atomic rebuild preserves all workspace chunks.
      const rebuilt = await index.rebuildWorkspace(projectPath);
      assert.equal(rebuilt.indexedFiles, 3);
      assert.equal(rebuilt.totalChunks, 3);
    } finally {
      index.close();
    }
  });
});

test('ledger inspection and Markdown/ledger recall preserve strict match, filtered OR fallback, and literal pagination', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const index = createWorkspaceMarkdownIndex({ embeddingProvider: null });
    const memoryText = '# 长期记忆\n## 用户偏好\nalpha beta\n## 关键决策\nalpha gamma\n';
    mkdirSync(path.dirname(getBotMemoryFilePath(projectPath)), { recursive: true });
    writeFileSync(getBotMemoryFilePath(projectPath), memoryText);
    const make = (id: string, text: string, time: number): BotMemoryLedgerRecord => ({
      opId: 'write-' + id, botId: 'bot', recordId: id, op: 'upsert', content: text,
      tier: 'semantic', category: 'decision', importance: 3, tags: [], recordedAtMs: time,
    });
    const a = make('a', 'alpha beta 95%', 100);
    const b = make('b', 'alpha gamma 85%', 200);
    try {
      await index.syncWorkspace(projectPath);
      await index.applyCommittedBatch(projectPath, [a, b], 100);
      const strict = { projectPath, query: 'alpha beta', nowMs: 300 };
      assert.deepEqual((await index.recallLedger(strict)).map(r => r.recordId), ['a']);
      assert.deepEqual((await index.recallWorkspace(strict)).map(r => r.content), ['alpha beta']);
      // The full strict match is filtered out: OR must still find the eligible single-token record.
      const fallback = await index.recallWorkspace({...strict, categories: ['decision']});
      assert.deepEqual(fallback.map(r => r.content), ['alpha gamma']);
      assert.equal((await index.listLedgerRecords(projectPath, { query: 'alpha absent' })).total, 2);
      assert.equal((await index.listLedgerRecords(projectPath, { query: 'alpha beta' })).total, 1);
      await index.applyCommittedBatch(projectPath, [{
        ...b, opId: 'invalidate-b', targetRecordId: b.recordId, op: 'invalidate', recordedAtMs: 400,
      }], 200);
      assert.deepEqual((await index.recallLedger({...strict, query: 'alpha gamma'})).map(r => r.recordId), ['a']);
      assert.deepEqual((await index.listLedgerRecords(projectPath, {query: '%', limit: 1})).records.map(r => r.recordId), ['a']);
      const page = await index.listLedgerRecords(projectPath, {query: '%', includeInvalidated: true, limit: 1, offset: 1});
      assert.equal(page.total, 2);
      assert.deepEqual(page.records.map(r => r.recordId), ['a']);
    } finally {
      index.close();
    }
  });
});


test('hybrid RRF recalls synonym queries via embeddings and gracefully degrades to FTS5 on embedding failure', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const knowledgeDir = getBotKnowledgeDirPath(projectPath);
    mkdirSync(knowledgeDir, { recursive: true });

    writeFileSync(
      path.join(knowledgeDir, 'containers.md'),
      [
        '# 容器编排规范',
        '',
        '## Docker 镜像发布',
        '所有后端服务构建统一打包进 Docker 镜像并推送内网仓库。',
        '',
      ].join('\n'),
      'utf8',
    );
    writeFileSync(
      path.join(knowledgeDir, 'typography.md'),
      [
        '# 视觉样式规范',
        '',
        '## 暗黑模式配色',
        '移动端输入框背景禁止纯白，保持低对比度深灰表面。',
        '',
      ].join('\n'),
      'utf8',
    );

    let failQueryEmbedding = false;
    // Deterministic 3D semantic vectors:
    // - dim 0: container/deployment concept (shares zero lexical tokens between "容器" / "Docker" and "k8s pod rollout")
    // - dim 1: dark mode / styling concept
    // - dim 2: fallback neutral axis
    const mockEmbeddingProvider: BotEmbeddingProvider = {
      modelId: 'mock-embed-v1',
      async embed(texts: string[]): Promise<number[][]> {
        if (failQueryEmbedding) {
          throw new Error('simulated embedding endpoint timeout');
        }
        return texts.map((text) => {
          const lower = text.toLowerCase();
          if (
            lower.includes('docker')
            || lower.includes('容器')
            || lower.includes('k8s')
            || lower.includes('pod')
            || lower.includes('rollout')
          ) {
            return [0.98, 0.05, 0.02];
          }
          if (lower.includes('暗黑') || lower.includes('配色') || lower.includes('theme')) {
            return [0.05, 0.98, 0.02];
          }
          return [0.0, 0.0, 1.0];
        });
      },
    };

    const index = createWorkspaceMarkdownIndex({ embeddingProvider: mockEmbeddingProvider });
    try {
      const synced = await index.syncWorkspace(projectPath);
      assert.equal(synced.totalChunks, 2);
      assert.equal(synced.embeddedChunks, 2);

      // Query has ZERO shared keywords with `containers.md`, yet vector + RRF recalls it cleanly!
      const semanticHits = await index.recallWorkspace({
        projectPath,
        query: 'k8s pod rollout',
        limit: 5,
      });
      assert.equal(semanticHits.length, 1);
      assert.match(semanticHits[0]?.content ?? '', /Docker 镜像/);

      // When embedding endpoint goes offline, lexical FTS5 still succeeds cleanly.
      failQueryEmbedding = true;
      const fallbackHits = await index.recallWorkspace({
        projectPath,
        query: '暗黑模式配色',
        limit: 5,
      });
      assert.ok(fallbackHits.length >= 1);
      assert.match(fallbackHits[0]?.content ?? '', /低对比度深灰表面/);
    } finally {
      index.close();
    }
  });
});

test('BotMemoryManager fuses ledger, workspace .bot/index.db, and pluggable external memory providers fail-open', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: '融合检索 Bot',
    });

    const knowledgeDir = getBotKnowledgeDirPath(projectPath);
    mkdirSync(knowledgeDir, { recursive: true });
    writeFileSync(
      path.join(knowledgeDir, 'asr-notes.md'),
      [
        '# 语音识别笔记',
        '',
        '## Parakeet ASR 延迟优化',
        '按需拉起 ASR 并开启 1.6s 重试缓存可显著降低首句延迟。',
        '',
      ].join('\n'),
      'utf8',
    );

    const mirroredRecordIds: string[] = [];
    const healthyExternal: BotExternalMemoryProvider = {
      id: 'mock-mem0',
      async recall({ query, nowMs }) {
        if (!query.includes('延迟')) {
          return [];
        }
        return [{
          recordId: 'ext:mock-mem0:1',
          tier: 'semantic',
          category: 'experience',
          content: '外部 Mem0 记录：端到端首句延迟目标压到 1300ms 以内。',
          importance: 5,
          score: 0.92,
          evidenceNote: 'external:mock-mem0',
          recordedAtMs: nowMs,
        }];
      },
      async retain({ record }) {
        mirroredRecordIds.push(record.recordId);
      },
    };

    const brokenExternal: BotExternalMemoryProvider = {
      id: 'offline-mem',
      async recall() {
        throw new Error('ECONNREFUSED');
      },
      async retain() {
        throw new Error('ECONNREFUSED');
      },
    };

    const workspaceIndex = createWorkspaceMarkdownIndex({ embeddingProvider: null });
    const manager = createBotMemoryManager({
      workspaceIndex,
      resolveProjectPath: (id) => (id === bot.botId ? projectPath : null),
      externalProviders: [healthyExternal, brokenExternal],
    });

    try {
      // Local retain succeeds even though `brokenExternal` throws, and mirrors to `healthyExternal`.
      const retained = await manager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '账本记录：排查语音链路延迟时先核对 VAD 切分阈值。',
        importance: 4,
      });
      assert.equal(retained.deduplicated, false);
      assert.deepEqual(mirroredRecordIds, [retained.record.recordId]);

      // Unified recall merges ledger + workspace `.bot/index.db` + external provider hits.
      const hits = await manager.recall({
        botId: bot.botId,
        query: '延迟',
        limit: 10,
      });
      const contents = hits.map((h) => h.content);
      assert.ok(contents.some((c) => c.includes('VAD 切分阈值')), 'should include ledger FTS5 hit');
      assert.ok(contents.some((c) => c.includes('Parakeet') || c.includes('1.6s 重试缓存')), 'should include workspace .bot/index.db hit');
      assert.ok(contents.some((c) => c.includes('外部 Mem0 记录')), 'should include healthy external provider hit');

      // Unified rebuild reconstructs both ledger FTS5 and workspace `.bot/index.db`.
      const rebuilt = await manager.rebuildFromLedger(bot.botId);
      assert.equal(rebuilt.indexedCount, 1);
      assert.ok((rebuilt.workspaceChunkCount ?? 0) >= 1);

      assert.equal(manager.unregisterExternalProvider('mock-mem0'), true);
      assert.equal(manager.unregisterExternalProvider('non-existent'), false);
    } finally {
      manager.close();
    }
  });
});

test('P1-3 & P2-3: semantic retain mirrors into MEMORY.md and invalidate prunes MEMORY.md & index.db', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({
      projectPath,
      name: '一致性 Bot',
    });

    const workspaceIndex = createWorkspaceMarkdownIndex({ embeddingProvider: null });
    const manager = createBotMemoryManager({
      workspaceIndex,
      resolveBotMeta: (id) => (id === bot.botId ? { projectPath, name: bot.name } : null),
    });

    try {
      // 1. Semantic retain mirrors into MEMORY.md with `<!-- mem:<recordId> -->` anchor.
      const retained = await manager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'preference',
        content: '过期环境配置：测试服旧地址为 10.0.0.99。',
        importance: 5,
      });
      const memoryFile = getBotMemoryFilePath(projectPath);
      const mdAfterRetain = await import('node:fs').then((m) => m.readFileSync(memoryFile, 'utf8'));
      assert.match(mdAfterRetain, new RegExp(`<!-- mem:${retained.record.recordId} -->`));
      assert.match(mdAfterRetain, /10\.0\.0\.99/);

      // 2. Invalidating the record removes it from ledger, MEMORY.md, AND `.bot/index.db` recall!
      await manager.invalidate({
        botId: bot.botId,
        targetRecordId: retained.record.recordId,
      });
      const mdAfterInvalidate = await import('node:fs').then((m) => m.readFileSync(memoryFile, 'utf8'));
      assert.doesNotMatch(mdAfterInvalidate, /10\.0\.0\.99/);
      assert.doesNotMatch(mdAfterInvalidate, new RegExp(retained.record.recordId));

      const recallAfterInvalidate = await manager.recall({
        botId: bot.botId,
        query: '10.0.0.99',
        limit: 5,
      });
      assert.equal(recallAfterInvalidate.length, 0);

      // 3. Superseding replaces old line in MEMORY.md atomically.
      const firstRule = await manager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '旧规范：使用 2 空格缩进。',
      });
      await manager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'decision',
        content: '新规范：TypeScript 统一 4 空格缩进。',
        supersedesRecordId: firstRule.record.recordId,
      });
      const mdAfterSupersede = await import('node:fs').then((m) => m.readFileSync(memoryFile, 'utf8'));
      assert.doesNotMatch(mdAfterSupersede, /2 空格缩进/);
      assert.match(mdAfterSupersede, /4 空格缩进/);
    } finally {
      manager.close();
    }
  });
});

test('P1-2, P2-1, P2-2: memory sync heals on idempotent retry, rebuild restores >200 semantic facts into MEMORY.md, and rebinds duplicate-text facts on invalidation', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const fsModule = await import('node:fs');
    const bot = botsService.createBot({
      projectPath,
      name: '全量与重试一致 Bot',
    });
    const memoryFile = getBotMemoryFilePath(projectPath);

    const workspaceIndex = createWorkspaceMarkdownIndex({ embeddingProvider: null });
    const manager = createBotMemoryManager({
      workspaceIndex,
      resolveBotMeta: (id) => (id === bot.botId ? { projectPath, name: bot.name } : null),
    });

    try {
      // 1. P2-1: Retain 205 semantic records, wipe MEMORY.md, then verify rebuildFromLedger
      // restores all 205 entries into MEMORY.md and re-indexes `.bot/index.db` cleanly.
      for (let i = 1; i <= 205; i += 1) {
        await manager.retain({
          botId: bot.botId,
          tier: 'semantic',
          category: 'decision',
          content: `存量长期决策条目 #${String(i).padStart(3, '0')}`,
          importance: 4,
        });
      }
      writeFileSync(memoryFile, '# 长期记忆\n', 'utf8');
      const rebuilt = await manager.rebuildFromLedger(bot.botId);
      assert.equal(rebuilt.indexedCount, 205);
      const exportedMd = fsModule.readFileSync(memoryFile, 'utf8');
      const archivePath = path.join(getBotKnowledgeDirPath(projectPath), 'memory-archive.md');
      const exportedArchiveMd = fsModule.existsSync(archivePath)
        ? fsModule.readFileSync(archivePath, 'utf8')
        : '';
      assert.match(`${exportedMd}\n${exportedArchiveMd}`, /存量长期决策条目 #001/);
      assert.match(exportedMd, /存量长期决策条目 #205/);

      // 2. P2-2: Two distinct recordIds sharing identical content — invalidating the first MUST
      // rebind MEMORY.md to the surviving second recordId instead of deleting the text!
      const dup1 = await manager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'preference',
        content: '重复正文规则：所有提交前必须跑 typecheck。',
      });
      const dup2 = await manager.retain({
        botId: bot.botId,
        tier: 'semantic',
        category: 'preference',
        content: '重复正文规则：所有提交前必须跑 typecheck。',
      });
      assert.notEqual(dup1.record.recordId, dup2.record.recordId);

      await manager.invalidate({
        botId: bot.botId,
        targetRecordId: dup1.record.recordId,
      });
      const mdAfterFirstDupInvalidate = fsModule.readFileSync(memoryFile, 'utf8');
      assert.match(mdAfterFirstDupInvalidate, /所有提交前必须跑 typecheck/);
      assert.match(mdAfterFirstDupInvalidate, new RegExp(`<!-- mem:${dup2.record.recordId} -->`));
      assert.doesNotMatch(mdAfterFirstDupInvalidate, new RegExp(`<!-- mem:${dup1.record.recordId} -->`));

      // Invalidating the second (last surviving) record removes the line completely.
      await manager.invalidate({
        botId: bot.botId,
        targetRecordId: dup2.record.recordId,
      });
      const mdAfterSecondDupInvalidate = fsModule.readFileSync(memoryFile, 'utf8');
      assert.doesNotMatch(mdAfterSecondDupInvalidate, /所有提交前必须跑 typecheck/);

      // 3. P1-2: Simulate MEMORY.md write failure during retain & invalidate, then verify
      // retrying the exact same opId heals MEMORY.md and `.bot/index.db` cleanly!
      const backupMd = fsModule.readFileSync(memoryFile, 'utf8');
      await rm(memoryFile, { force: true });
      mkdirSync(memoryFile, { recursive: true });

      const retryOpId = 'op-heal-retain-1';
      await assert.rejects(
        () => manager.retain({
          botId: bot.botId,
          opId: retryOpId,
          tier: 'semantic',
          category: 'decision',
          content: '故障恢复验证记忆：重启后可幂等修复。',
        }),
        (error: unknown) => (error as { code?: string }).code === 'BOT_MEMORY_WORKSPACE_SYNC_FAILED',
      );

      // Restore MEMORY.md -> idempotent retry with same opId heals MEMORY.md!
      await rm(memoryFile, { recursive: true, force: true });
      writeFileSync(memoryFile, backupMd, 'utf8');

      const healedRetain = await manager.retain({
        botId: bot.botId,
        opId: retryOpId,
        tier: 'semantic',
        category: 'decision',
        content: '故障恢复验证记忆：重启后可幂等修复。',
      });
      assert.equal(healedRetain.deduplicated, true);
      assert.match(fsModule.readFileSync(memoryFile, 'utf8'), /重启后可幂等修复/);

      // Same healing guarantee for invalidate retry!
      const mdBeforeInvalidateFail = fsModule.readFileSync(memoryFile, 'utf8');
      await rm(memoryFile, { force: true });
      mkdirSync(memoryFile, { recursive: true });

      const invalidateOpId = 'op-heal-invalidate-1';
      await assert.rejects(
        () => manager.invalidate({
          botId: bot.botId,
          opId: invalidateOpId,
          targetRecordId: healedRetain.record.recordId,
        }),
        (error: unknown) => (error as { code?: string }).code === 'BOT_MEMORY_WORKSPACE_SYNC_FAILED',
      );

      await rm(memoryFile, { recursive: true, force: true });
      writeFileSync(memoryFile, mdBeforeInvalidateFail, 'utf8');

      const healedInvalidate = await manager.invalidate({
        botId: bot.botId,
        opId: invalidateOpId,
        targetRecordId: healedRetain.record.recordId,
      });
      assert.equal(healedInvalidate.deduplicated, true);
      assert.doesNotMatch(fsModule.readFileSync(memoryFile, 'utf8'), /重启后可幂等修复/);
      const recallAfterHeal = await manager.recall({
        botId: bot.botId,
        query: '重启后可幂等修复',
      });
      assert.equal(recallAfterHeal.length, 0);
    } finally {
      manager.close();
    }
  });
});

test('Round-3 P2: rebuildFromLedger propagates index failures and retain retry heals workspace index & mirrors to external providers once', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const fsModule = await import('node:fs');
    const bot = botsService.createBot({
      projectPath,
      name: '异常恢复专项 Bot',
    });
    const memoryFile = getBotMemoryFilePath(projectPath);

    const realWorkspaceIndex = createWorkspaceMarkdownIndex({ embeddingProvider: null });
    let syncWorkspaceCalls = 0;
    let failFirstSync = true;
    let failRebuild = false;
    const flakyWorkspaceIndex: typeof realWorkspaceIndex = {
      ...realWorkspaceIndex,
      async syncWorkspace(targetPath) {
        syncWorkspaceCalls += 1;
        if (failFirstSync) {
          failFirstSync = false;
          throw new Error('EIO: simulated workspace index sync failure');
        }
        return realWorkspaceIndex.syncWorkspace(targetPath);
      },
      async rebuildWorkspace(targetPath, ledger) {
        if (failRebuild) {
          throw new Error('EIO: simulated workspace index rebuild failure');
        }
        return realWorkspaceIndex.rebuildWorkspace(targetPath, ledger);
      },
    };

    const externalMirroredOpIds: string[] = [];
    const externalProvider: BotExternalMemoryProvider = {
      id: 'ext-retry-test',
      async recall() {
        return [];
      },
      async retain({ record }) {
        externalMirroredOpIds.push(record.opId);
      },
    };

    const manager = createBotMemoryManager({
      workspaceIndex: flakyWorkspaceIndex,
      resolveBotMeta: (id) => (id === bot.botId ? { projectPath, name: bot.name } : null),
      externalProviders: [externalProvider],
    });

    try {
      // 1. Retain writes MEMORY.md but fails during workspace index sync; retrying the same opId
      // MUST re-invoke syncWorkspace even when MEMORY.md already contains the entry, and mirror once.
      const syncFailOpId = 'op-sync-fail-1';
      await assert.rejects(
        () => manager.retain({
          botId: bot.botId,
          opId: syncFailOpId,
          tier: 'semantic',
          category: 'decision',
          content: '索引补同步测试条目：首次写完 MEMORY.md 但索引失败。',
        }),
        (error: unknown) => (error as { code?: string }).code === 'BOT_MEMORY_WORKSPACE_SYNC_FAILED',
      );
      assert.equal(syncWorkspaceCalls, 1);
      assert.match(fsModule.readFileSync(memoryFile, 'utf8'), /首次写完 MEMORY\.md 但索引失败/);
      assert.deepEqual(externalMirroredOpIds, []);

      const healedSync = await manager.retain({
        botId: bot.botId,
        opId: syncFailOpId,
        tier: 'semantic',
        category: 'decision',
        content: '索引补同步测试条目：首次写完 MEMORY.md 但索引失败。',
      });
      assert.equal(healedSync.deduplicated, true);
      assert.equal(syncWorkspaceCalls, 2);
      assert.deepEqual(externalMirroredOpIds, [syncFailOpId]);

      // 2. rebuildFromLedger MUST throw when workspace index rebuild fails instead of returning success.
      failRebuild = true;
      await assert.rejects(
        () => manager.rebuildFromLedger(bot.botId),
        (error: unknown) => (error as { code?: string }).code === 'BOT_MEMORY_WORKSPACE_SYNC_FAILED',
      );
      failRebuild = false;

      // 3. When local MEMORY.md sync fails on initial retain, external provider was not called yet;
      // retrying with the same opId after disk recovery MUST mirror to external provider exactly once.
      const savedMd = fsModule.readFileSync(memoryFile, 'utf8');
      await rm(memoryFile, { force: true });
      mkdirSync(memoryFile, { recursive: true });

      const extOpId = 'op-ext-mirror-retry-1';
      await assert.rejects(
        () => manager.retain({
          botId: bot.botId,
          opId: extOpId,
          tier: 'semantic',
          category: 'preference',
          content: '外部记忆补写验证：本地失败后重试须补写外部提供者。',
        }),
        (error: unknown) => (error as { code?: string }).code === 'BOT_MEMORY_WORKSPACE_SYNC_FAILED',
      );
      assert.deepEqual(externalMirroredOpIds, [syncFailOpId]);

      // Restore MEMORY.md -> idempotent retry heals local Markdown AND mirrors to external provider.
      await rm(memoryFile, { recursive: true, force: true });
      writeFileSync(memoryFile, savedMd, 'utf8');

      const retry1 = await manager.retain({
        botId: bot.botId,
        opId: extOpId,
        tier: 'semantic',
        category: 'preference',
        content: '外部记忆补写验证：本地失败后重试须补写外部提供者。',
      });
      assert.equal(retry1.deduplicated, true);
      assert.deepEqual(externalMirroredOpIds, [syncFailOpId, extOpId]);

      // A subsequent idempotent retry MUST NOT duplicate the external provider retain call.
      const retry2 = await manager.retain({
        botId: bot.botId,
        opId: extOpId,
        tier: 'semantic',
        category: 'preference',
        content: '外部记忆补写验证：本地失败后重试须补写外部提供者。',
      });
      assert.equal(retry2.deduplicated, true);
      assert.deepEqual(externalMirroredOpIds, [syncFailOpId, extOpId]);
    } finally {
      manager.close();
    }
  });
});

test('same-opId retain retries never replay invalidated or superseded records to external providers (even after close/reopen), while active records still heal exactly once', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const bot = botsService.createBot({ projectPath, name: '外部重放防护 Bot' });

    const mirroredOpIds: string[] = [];
    let failNextMirror = false;
    const externalProvider: BotExternalMemoryProvider = {
      id: 'ext-replay-guard',
      async recall() {
        return [];
      },
      async retain({ record }) {
        if (failNextMirror) {
          failNextMirror = false;
          throw new Error('EIO: simulated external outage');
        }
        mirroredOpIds.push(record.opId);
      },
    };
    // Every manager shares one workspace `.bot/` directory, so a fresh instance behaves like a restart.
    const buildManager = (): BotMemoryManager => createBotMemoryManager({
      workspaceIndex: createWorkspaceMarkdownIndex({ embeddingProvider: null }),
      resolveBotMeta: (id) => (id === bot.botId ? { projectPath, name: bot.name } : null),
      externalProviders: [externalProvider],
    });

    const doomedInput: RetainBotMemoryInput = {
      botId: bot.botId,
      opId: 'op-doomed',
      tier: 'semantic',
      category: 'decision',
      content: '随后被用户标失效的决策',
    };
    const supersededInput: RetainBotMemoryInput = {
      botId: bot.botId,
      opId: 'op-superseded',
      tier: 'semantic',
      category: 'preference',
      content: '随后被新记录替代的旧偏好',
    };
    const unmirroredInput: RetainBotMemoryInput = {
      botId: bot.botId,
      opId: 'op-unmirrored',
      tier: 'episodic',
      category: 'experience',
      content: '首次外部推送失败、随后又被标失效的记录',
    };
    const healingInput: RetainBotMemoryInput = {
      botId: bot.botId,
      opId: 'op-healing',
      tier: 'episodic',
      category: 'experience',
      content: '首次外部推送失败、但仍然有效的记录',
    };

    const first = buildManager();
    let reopened: BotMemoryManager | null = null;
    try {
      const doomed = await first.retain(doomedInput);
      const superseded = await first.retain(supersededInput);
      await first.retain({
        botId: bot.botId,
        opId: 'op-replacement',
        tier: 'semantic',
        category: 'preference',
        content: '替代后的新偏好',
        supersedesRecordId: superseded.record.recordId,
      });
      failNextMirror = true;
      const unmirrored = await first.retain(unmirroredInput);
      failNextMirror = true;
      await first.retain(healingInput);

      await first.invalidate({ botId: bot.botId, targetRecordId: doomed.record.recordId, opId: 'op-invalidate-doomed' });
      await first.invalidate({
        botId: bot.botId,
        targetRecordId: unmirrored.record.recordId,
        opId: 'op-invalidate-unmirrored',
      });
      assert.deepEqual(mirroredOpIds, ['op-doomed', 'op-superseded', 'op-replacement']);

      // Same process: a record whose mirror never succeeded is skipped once it has been invalidated.
      const unmirroredRetry = await first.retain(unmirroredInput);
      assert.equal(unmirroredRetry.deduplicated, true);
      assert.deepEqual(mirroredOpIds, ['op-doomed', 'op-superseded', 'op-replacement']);

      // Close & reopen: the in-memory "already mirrored" set is gone, dead records must still stay dead.
      first.close();
      const reopenedManager = buildManager();
      reopened = reopenedManager;

      const doomedRetry = await reopenedManager.retain(doomedInput);
      const supersededRetry = await reopenedManager.retain(supersededInput);
      assert.equal(doomedRetry.deduplicated, true);
      assert.equal(supersededRetry.deduplicated, true);
      assert.deepEqual(
        mirroredOpIds,
        ['op-doomed', 'op-superseded', 'op-replacement'],
        'invalidated and superseded records must not be replayed after restart',
      );

      // An active record whose earlier mirror failed is healed by the retry, exactly once.
      const healingRetry = await reopenedManager.retain(healingInput);
      assert.equal(healingRetry.deduplicated, true);
      assert.deepEqual(mirroredOpIds, ['op-doomed', 'op-superseded', 'op-replacement', 'op-healing']);
      await reopenedManager.retain(healingInput);
      assert.equal(mirroredOpIds.filter((opId) => opId === 'op-healing').length, 1);

      // Idempotency / conflict semantics are unchanged.
      await assert.rejects(
        () => reopenedManager.retain({ ...healingInput, content: '同 opId 但载荷不一致' }),
        (error: unknown) => (error as { code?: string }).code === 'BOT_MEMORY_OP_CONFLICT',
      );
    } finally {
      reopened?.close();
      first.close();
    }
  });
});

test('embedding sync chunks requests in batches of 32, keeps successful batches on partial failure, and retries missing chunks', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const knowledgeDir = getBotKnowledgeDirPath(projectPath);
    mkdirSync(knowledgeDir, { recursive: true });
    // Build 40 H2 sections -> 40 chunks (batches of 32 + 8).
    const sections = Array.from({ length: 40 }, (_, i) => `## 条目 ${i + 1}\n第 ${i + 1} 条测试规范内容。`);
    writeFileSync(path.join(knowledgeDir, 'batch.md'), `# 批量文档\n\n${sections.join('\n\n')}\n`, 'utf8');

    const batchSizes: number[] = [];
    let failSecondBatch = true;
    const provider: BotEmbeddingProvider = {
      modelId: 'batch-embed-v1',
      async embed(texts: string[]): Promise<number[][]> {
        batchSizes.push(texts.length);
        if (failSecondBatch && batchSizes.length === 2) {
          failSecondBatch = false;
          throw new Error('simulated transient batch 2 error');
        }
        return texts.map(() => [0.6, 0.8]);
      },
    };

    const index = createWorkspaceMarkdownIndex({ embeddingProvider: provider });
    try {
      const firstSync = await index.syncWorkspace(projectPath);
      assert.deepEqual(batchSizes, [32, 8]);
      assert.equal(firstSync.totalChunks, 40);
      assert.equal(firstSync.embeddedChunks, 32);

      // Next sync retries because batch 2 left missing embeddings and did not mark embedding_model complete.
      const secondSync = await index.syncWorkspace(projectPath);
      assert.deepEqual(batchSizes, [32, 8, 32, 8]);
      assert.equal(secondSync.totalChunks, 40);
      assert.equal(secondSync.embeddedChunks, 40);

      // Subsequent sync with no changes skips all embedding calls.
      const thirdSync = await index.syncWorkspace(projectPath);
      assert.equal(batchSizes.length, 4);
      assert.equal(thirdSync.indexedFiles, 0);
    } finally {
      index.close();
    }
  });
});

test('vector cosine threshold defaults to 0.3, respects CLOUDCLI_BOT_EMBEDDING_MIN_COSINE, and ignores invalid values', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const prevMin = process.env.CLOUDCLI_BOT_EMBEDDING_MIN_COSINE;
    const knowledgeDir = getBotKnowledgeDirPath(projectPath);
    mkdirSync(knowledgeDir, { recursive: true });
    writeFileSync(
      path.join(knowledgeDir, 'cos.md'),
      [
        '# 阈值测试',
        '',
        '## 高相关项',
        'alpha concept document',
        '',
        '## 中低相关项',
        'beta concept document',
        '',
        '## 低相关项',
        'gamma concept document',
        '',
      ].join('\n'),
      'utf8',
    );

    // Query vector is [1, 0]. Doc vectors yield exact cosines:
    // alpha = 0.50, beta = 0.35, gamma = 0.28.
    const provider: BotEmbeddingProvider = {
      modelId: 'cos-embed-v1',
      async embed(texts: string[]): Promise<number[][]> {
        return texts.map((text) => {
          if (text.includes('alpha')) {
            return [0.5, Math.sqrt(1 - 0.5 * 0.5)];
          }
          if (text.includes('beta')) {
            return [0.35, Math.sqrt(1 - 0.35 * 0.35)];
          }
          if (text.includes('gamma')) {
            return [0.28, Math.sqrt(1 - 0.28 * 0.28)];
          }
          return [1, 0];
        });
      },
    };

    try {
      // Default 0.3: alpha (0.50) and beta (0.35) match; gamma (0.28) is filtered out.
      delete process.env.CLOUDCLI_BOT_EMBEDDING_MIN_COSINE;
      const defaultIndex = createWorkspaceMarkdownIndex({ embeddingProvider: provider });
      const defaultHits = await defaultIndex.recallWorkspace({
        projectPath,
        query: 'unrelated token',
        limit: 10,
      });
      assert.deepEqual(
        defaultHits.map((h) => h.evidenceNote?.split(' > ').pop()),
        ['高相关项', '中低相关项'],
      );
      defaultIndex.close();

      // Custom env 0.42: only alpha (0.50) survives.
      process.env.CLOUDCLI_BOT_EMBEDDING_MIN_COSINE = '0.42';
      const customIndex = createWorkspaceMarkdownIndex({ embeddingProvider: provider });
      const customHits = await customIndex.recallWorkspace({
        projectPath,
        query: 'unrelated token',
        limit: 10,
      });
      assert.deepEqual(
        customHits.map((h) => h.evidenceNote?.split(' > ').pop()),
        ['高相关项'],
      );
      customIndex.close();

      // Invalid env values fall back to default 0.3.
      for (const bad of ['abc', '-0.1', '1.5', '   ']) {
        process.env.CLOUDCLI_BOT_EMBEDDING_MIN_COSINE = bad;
        const fallbackIndex = createWorkspaceMarkdownIndex({ embeddingProvider: provider });
        const fallbackHits = await fallbackIndex.recallWorkspace({
          projectPath,
          query: 'unrelated token',
          limit: 10,
        });
        assert.deepEqual(
          fallbackHits.map((h) => h.evidenceNote?.split(' > ').pop()),
          ['高相关项', '中低相关项'],
        );
        fallbackIndex.close();
      }
    } finally {
      if (prevMin === undefined) {
        delete process.env.CLOUDCLI_BOT_EMBEDDING_MIN_COSINE;
      } else {
        process.env.CLOUDCLI_BOT_EMBEDDING_MIN_COSINE = prevMin;
      }
    }
  });
});

test('createEnvEmbeddingProvider honors CLOUDCLI_BOT_EMBEDDING_TIMEOUT_MS and falls back on invalid values', async () => {
  const prevUrl = process.env.CLOUDCLI_BOT_EMBEDDING_URL;
  const prevModel = process.env.CLOUDCLI_BOT_EMBEDDING_MODEL;
  const prevTimeout = process.env.CLOUDCLI_BOT_EMBEDDING_TIMEOUT_MS;
  const prevFetch = globalThis.fetch;

  try {
    process.env.CLOUDCLI_BOT_EMBEDDING_URL = 'http://127.0.0.1:9999/v1/embeddings';
    process.env.CLOUDCLI_BOT_EMBEDDING_MODEL = 'timeout-test-model';
    process.env.CLOUDCLI_BOT_EMBEDDING_TIMEOUT_MS = '30';

    globalThis.fetch = ((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => {
        reject(new Error('aborted by timeout'));
      }, { once: true });
    })) as typeof fetch;

    const timedProvider = createEnvEmbeddingProvider();
    assert.ok(timedProvider);
    await assert.rejects(() => timedProvider.embed(['hello']), /aborted by timeout/);

    // Invalid timeout values still yield a working provider (default 8000ms).
    process.env.CLOUDCLI_BOT_EMBEDDING_TIMEOUT_MS = 'not-a-number';
    globalThis.fetch = (async () => new Response(
      JSON.stringify({ data: [{ index: 0, embedding: [0.1, 0.2] }] }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch;

    const fallbackProvider = createEnvEmbeddingProvider();
    assert.ok(fallbackProvider);
    assert.deepEqual(await fallbackProvider.embed(['hello']), [[0.1, 0.2]]);
  } finally {
    globalThis.fetch = prevFetch;
    if (prevUrl === undefined) delete process.env.CLOUDCLI_BOT_EMBEDDING_URL;
    else process.env.CLOUDCLI_BOT_EMBEDDING_URL = prevUrl;
    if (prevModel === undefined) delete process.env.CLOUDCLI_BOT_EMBEDDING_MODEL;
    else process.env.CLOUDCLI_BOT_EMBEDDING_MODEL = prevModel;
    if (prevTimeout === undefined) delete process.env.CLOUDCLI_BOT_EMBEDDING_TIMEOUT_MS;
    else process.env.CLOUDCLI_BOT_EMBEDDING_TIMEOUT_MS = prevTimeout;
  }
});

test('ledger memory_records supports synonym vector recall, excludes invalidated rows, and shares one query embedding per recall()', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const botId = 'bot-ledger-vec-1';
    const queryEmbedCalls: string[] = [];
    const provider: BotEmbeddingProvider = {
      modelId: 'ledger-vec-v1',
      async embed(texts: string[]): Promise<number[][]> {
        if (texts.length === 1 && texts[0] === '包管理器') {
          queryEmbedCalls.push(texts[0]);
        }
        return texts.map((text) => {
          if (text.includes('pnpm') || text.includes('包管理器')) {
            return [1, 0, 0];
          }
          if (text.includes('Docker') || text.includes('容器')) {
            return [0, 1, 0];
          }
          return [0, 0, 1];
        });
      },
    };

    const workspaceIndex = createWorkspaceMarkdownIndex({
      embeddingProvider: provider,
      minVectorCosine: 0.4,
    });
    const manager = createBotMemoryManager({
      workspaceIndex,
      resolveProjectPath: (id) => (id === botId ? projectPath : null),
    });

    try {
      const retained = await manager.retain({
        botId,
        tier: 'semantic',
        category: 'preference',
        content: 'JavaScript 项目统一使用 pnpm 安装依赖',
        whenCondition: '安装前端依赖时',
        tags: ['tooling'],
        importance: 5,
      });
      const toInvalidate = await manager.retain({
        botId,
        tier: 'semantic',
        category: 'preference',
        content: '旧规范：使用 pnpm 7 锁文件',
        importance: 4,
      });
      await manager.retain({
        botId,
        tier: 'episodic',
        category: 'experience',
        content: '线上 Docker 容器日志已切到 stdout',
        importance: 3,
      });
      await manager.invalidate({ botId, targetRecordId: toInvalidate.record.recordId });

      // Synonym query "包管理器" has zero FTS5 token overlap with "pnpm", yet vector recall finds it.
      const hits = await manager.recall({ botId, query: '包管理器', limit: 5 });
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.recordId, retained.record.recordId);
      assert.ok(hits.every((hit) => hit.recordId !== toInvalidate.record.recordId));
      // Query embedding was computed ONCE and shared between recallLedger and recallWorkspace.
      assert.equal(queryEmbedCalls.length, 1);
    } finally {
      manager.close();
    }
  });
});

test('ledger vector backfill batches by 32, survives partial failure, and hot-switches modelId & minVectorCosine dynamically', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const botId = 'bot-ledger-vec-2';
    const batchSizes: number[] = [];
    let failSecondBatch = true;
    let activeModel = 'ledger-batch-v1';
    let activeMinCosine = 0.3;

    const makeProvider = (modelId: string): BotEmbeddingProvider => ({
      modelId,
      async embed(texts: string[]): Promise<number[][]> {
        // Distinguish batch sync from single query probes.
        if (texts.length > 1) {
          batchSizes.push(texts.length);
          if (failSecondBatch && batchSizes.length === 2) {
            failSecondBatch = false;
            throw new Error('simulated ledger batch 2 outage');
          }
        }
        return texts.map((text) => {
          if (text.includes('special-alpha')) {
            return [0.5, Math.sqrt(1 - 0.5 * 0.5)];
          }
          if (text.includes('special-beta')) {
            return [0.35, Math.sqrt(1 - 0.35 * 0.35)];
          }
          return [0, 1];
        });
      },
    });

    let currentProvider: BotEmbeddingProvider | null = null;
    const workspaceIndex = createWorkspaceMarkdownIndex({
      embeddingProvider: () => currentProvider,
      minVectorCosine: () => activeMinCosine,
    });
    const manager = createBotMemoryManager({
      workspaceIndex,
      resolveProjectPath: (id) => (id === botId ? projectPath : null),
    });

    try {
      // Seed 40 ledger records while embedding is disabled (pure FTS5).
      for (let i = 0; i < 40; i += 1) {
        const suffix = i === 0 ? 'special-alpha' : i === 1 ? 'special-beta' : `item-${i}`;
        await manager.retain({
          botId,
          tier: 'episodic',
          category: 'observation',
          content: `记录编号 ${i} (${suffix})`,
          importance: 3,
        });
      }

      // Hot-enable embedding provider: first recall backfills 40 rows (newest-first) in batches of 32 + 8,
      // batch 2 (containing items 0..7 including special-alpha & special-beta) fails transiently, so
      // ledger_embedding_model stays unset and those 8 rows remain unembedded on this call.
      currentProvider = makeProvider(activeModel);
      const firstHits = await workspaceIndex.recallLedger({
        projectPath,
        query: 'unrelated-probe',
        precomputedQueryVector: [1, 0],
        limit: 10,
      });
      assert.deepEqual(batchSizes, [32, 8]);
      assert.equal(firstHits.length, 0);

      // Next recall only backfills the 8 missing rows (not all 40), and both special items now match.
      const secondHits = await workspaceIndex.recallLedger({
        projectPath,
        query: 'unrelated-probe',
        precomputedQueryVector: [1, 0],
        limit: 10,
      });
      assert.deepEqual(batchSizes, [32, 8, 8]);
      assert.equal(secondHits.length, 2);

      // Hot-raise minVectorCosine from 0.3 -> 0.42: beta (0.35) is now filtered out immediately.
      activeMinCosine = 0.42;
      const stricterHits = await workspaceIndex.recallLedger({
        projectPath,
        query: 'unrelated-probe',
        precomputedQueryVector: [1, 0],
        limit: 10,
      });
      assert.equal(stricterHits.length, 1);
      assert.ok(stricterHits[0]?.content.includes('special-alpha'));
      // No extra backfill batches because ledger_embedding_model matched activeModel.
      assert.deepEqual(batchSizes, [32, 8, 8]);

      // Hot-switch modelId: triggers automatic re-embedding of all 40 rows (32 + 8).
      activeModel = 'ledger-batch-v2';
      currentProvider = makeProvider(activeModel);
      await workspaceIndex.recallLedger({
        projectPath,
        query: 'unrelated-probe',
        precomputedQueryVector: [1, 0],
        limit: 10,
      });
      assert.deepEqual(batchSizes, [32, 8, 8, 32, 8]);
    } finally {
      manager.close();
    }
  });
});

test('workspace markdown embeddings automatically recover for unmodified files after a transient embedding outage', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const knowledgeDir = getBotKnowledgeDirPath(projectPath);
    mkdirSync(knowledgeDir, { recursive: true });

    const baselinePath = path.join(knowledgeDir, 'baseline.md');
    writeFileSync(
      baselinePath,
      ['# 基线文档', '', '## 发布流程', '发版前先执行代码评审。', ''].join('\n'),
      'utf8',
    );
    const oldTime = new Date(Date.now() - 10_000);
    utimesSync(baselinePath, oldTime, oldTime);

    let outage = false;
    const embeddedTexts: string[] = [];
    const provider: BotEmbeddingProvider = {
      modelId: 'recovery-embed-v1',
      async embed(texts: string[]): Promise<number[][]> {
        if (outage) {
          throw new Error('simulated transient embedding outage');
        }
        embeddedTexts.push(...texts);
        return texts.map((text) => {
          if (text.includes('Docker') || text.includes('k8s')) {
            return [0.98, 0.05, 0.02];
          }
          return [0.05, 0.98, 0.02];
        });
      },
    };

    const index = createWorkspaceMarkdownIndex({ embeddingProvider: provider });
    try {
      // 1. Initial healthy sync persists `embedding_model = recovery-embed-v1`.
      const firstSync = await index.syncWorkspace(projectPath);
      assert.equal(firstSync.indexedFiles, 1);
      assert.equal(firstSync.embeddedChunks, 1);

      // 2. Transient outage while indexing a newly added file whose mtime is already > 2s old.
      outage = true;
      const outagePath = path.join(knowledgeDir, 'containers.md');
      writeFileSync(
        outagePath,
        ['# 容器规范', '', '## 镜像发布', '服务统一打包为 Docker 镜像。', ''].join('\n'),
        'utf8',
      );
      utimesSync(outagePath, oldTime, oldTime);

      const degradedSync = await index.syncWorkspace(projectPath);
      assert.equal(degradedSync.indexedFiles, 1);
      assert.equal(degradedSync.embeddedChunks, 0);

      // 3. Embedding service recovers without touching `containers.md`; next sync must retry it
      // without re-embedding the already-complete `baseline.md`.
      outage = false;
      embeddedTexts.length = 0;
      const recoveredSync = await index.syncWorkspace(projectPath);
      assert.equal(recoveredSync.indexedFiles, 1);
      assert.equal(recoveredSync.embeddedChunks, 1);
      assert.equal(embeddedTexts.length, 1);
      assert.match(embeddedTexts[0] ?? '', /Docker/);

      // Synonym semantic recall succeeds now that embeddings recovered.
      const semanticHits = await index.recallWorkspace({
        projectPath,
        query: 'k8s rollout',
        limit: 5,
      });
      assert.equal(semanticHits.length, 1);
      assert.match(semanticHits[0]?.content ?? '', /Docker 镜像/);
    } finally {
      index.close();
    }
  });
});

test('Schema v3 + P0/P1 integration: local MEMORY.md CAS precedes embedding HTTP calls without double-embedding, rebuildFromLedger absorbs hand-written lines, and offline recall fails over after 1 probe', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const botId = 'bot-v3-p1-integration';
    const memoryFile = getBotMemoryFilePath(projectPath);
    const knowledgeDir = getBotKnowledgeDirPath(projectPath);
    mkdirSync(knowledgeDir, { recursive: true });

    let embedCalls = 0;
    let memoryChunkEmbedCalls = 0;
    let sawAnchoredMemoryFileDuringEmbed = false;
    let injectConcurrentEditDuringEmbed = false;
    let providerOffline = false;

    const provider: BotEmbeddingProvider = {
      modelId: 'v3-p1-embed-model',
      async embed(texts: string[]): Promise<number[][]> {
        embedCalls += 1;
        if (providerOffline) {
          throw new Error('simulated oMLX connection refused');
        }
        if (readFileSync(memoryFile, 'utf8').includes('<!-- mem:')) {
          sawAnchoredMemoryFileDuringEmbed = true;
        }
        if (texts.some((t) => t.includes('HAND_SYNC_RULE'))) {
          // Track how many times the MEMORY.md chunk (which carries headingPath prefix) is embedded.
          if (texts.some((t) => t.includes('Preferences') || t.includes('用户偏好'))) {
            memoryChunkEmbedCalls += 1;
          }
        }
        if (injectConcurrentEditDuringEmbed) {
          injectConcurrentEditDuringEmbed = false;
          const currentDisk = readFileSync(memoryFile, 'utf8');
          writeFileSync(
            memoryFile,
            `${currentDisk.trimEnd()}\n- CONCURRENT_DURING_EMBED: 向量请求期间并发追加的新偏好\n`,
            'utf8',
          );
        }
        return texts.map((text) => {
          if (text.includes('pnpm') || text.includes('前端包管理')) {
            return [1, 0, 0];
          }
          return [0, 1, 0];
        });
      },
    };

    const workspaceIndex = createWorkspaceMarkdownIndex({
      embeddingProvider: provider,
      minVectorCosine: 0.4,
    });
    const manager = createBotMemoryManager({
      workspaceIndex,
      resolveBotMeta: (id) => (id === botId ? { projectPath, name: '合流验证 Bot', status: 'active' } : null),
    });

    try {
      // 1) Coupling Point 1: Hand-edit MEMORY.md -> local anchor CAS finishes BEFORE HTTP embedding starts,
      //    MEMORY.md chunk is embedded only ONCE (no post-embed anchor rewrite), and concurrent edits during
      //    slow HTTP embedding are NOT overwritten or stamped over!
      writeFileSync(
        memoryFile,
        [
          '# Memory — 合流验证 Bot',
          '',
          '## 用户偏好与习惯',
          '- HAND_SYNC_RULE: 统一采用 pnpm 管理依赖',
          '',
        ].join('\n'),
        'utf8',
      );
      injectConcurrentEditDuringEmbed = true;
      await manager.listRecords(botId);

      assert.equal(
        sawAnchoredMemoryFileDuringEmbed,
        true,
        'local MEMORY.md anchor CAS must write to disk BEFORE async embedding HTTP requests start',
      );
      assert.equal(
        memoryChunkEmbedCalls,
        1,
        'MEMORY.md chunk must be embedded once rather than re-embedded after anchor backfill',
      );

      // The concurrent edit written while the embedding HTTP call was in flight must be reconciled on the next read!
      const afterConcurrent = await manager.listRecords(botId);
      assert.equal(afterConcurrent.total, 2);
      assert.ok(afterConcurrent.records.some((r) => r.content.includes('CONCURRENT_DURING_EMBED')));

      // 2) Coupling Point 2: User hand-writes a new untagged bullet into MEMORY.md and immediately clicks
      //    "Rebuild Index" (`rebuildFromLedger`) -> must absorb & anchor the hand-written bullet AND embed it!
      const currentMd = readFileSync(memoryFile, 'utf8');
      writeFileSync(
        memoryFile,
        `${currentMd.trimEnd()}\n- REBUILD_HANDWRITTEN_PREF: 重建索引前手写的规则绝不能丢失\n`,
        'utf8',
      );
      const rebuilt = await manager.rebuildFromLedger(botId);
      assert.equal(rebuilt.indexedCount, 3);
      assert.match(readFileSync(memoryFile, 'utf8'), /REBUILD_HANDWRITTEN_PREF.*<!-- mem:/);
      const synonymHits = await manager.recall({ botId, query: '前端包管理', limit: 5 });
      assert.ok(synonymHits.some((h) => h.content.includes('HAND_SYNC_RULE')));

      // 3) Coupling Point 3: Embedding provider goes offline while unembedded ledger & Markdown changes exist ->
      //    `recall()` must probe `embed()` AT MOST ONCE and immediately return FTS5 hits from both ledger and Markdown!
      providerOffline = true;
      await manager.retain({
        botId,
        tier: 'episodic',
        category: 'experience',
        content: 'OFFLINE_LEDGER_FACT: 离线期间新增的网关限流经验',
        importance: 4,
      });
      writeFileSync(
        path.join(knowledgeDir, 'offline-note.md'),
        '# 网关笔记\n\n## 限流策略\nOFFLINE_MD_NOTE: 网关限流突发桶容量设为 200。\n',
        'utf8',
      );

      embedCalls = 0;
      const offlineHits = await manager.recall({ botId, query: '网关限流', limit: 5 });
      assert.equal(
        embedCalls,
        1,
        'offline recall() must fail over to FTS5 after 1 query probe without redundant ledger/markdown backfill timeouts',
      );
      assert.ok(offlineHits.some((h) => h.content.includes('OFFLINE_LEDGER_FACT')));
      assert.ok(offlineHits.some((h) => h.content.includes('OFFLINE_MD_NOTE')));
    } finally {
      manager.close();
    }
  });
});

test('P2 external memory decoupling: forwards invalidate & supersede invalidations to external providers, filters stale external recall hits via local tombstones, and honors AbortSignal', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const botId = 'bot-p2-external-decouple';
    const invalidatedTargets: string[] = [];
    const retainedExternal = new Map<string, string>();
    let simulateOfflineMissedDelete = false;
    let sawRecallSignal = false;

    const fullExternal = {
      id: 'graphiti-bridge',
      async recall(
        input: { query: string; nowMs: number },
        signal?: AbortSignal,
      ) {
        sawRecallSignal = signal instanceof AbortSignal;
        const out = [];
        for (const [recordId, content] of retainedExternal.entries()) {
          if (content.includes(input.query) || input.query.includes('缓存一致性')) {
            out.push({
              recordId,
              tier: 'semantic' as const,
              category: 'decision' as const,
              content,
              importance: 5,
              score: 0.94,
              evidenceNote: 'external:graphiti-bridge',
              recordedAtMs: input.nowMs,
            });
          }
        }
        return out;
      },
      async retain(input: { record: { recordId: string; content: string } }) {
        retainedExternal.set(input.record.recordId, input.record.content);
      },
      async invalidate(input: { targetRecordId: string }) {
        invalidatedTargets.push(input.targetRecordId);
        if (!simulateOfflineMissedDelete) {
          retainedExternal.delete(input.targetRecordId);
        }
      },
    } as BotExternalMemoryProvider;

    const manager = createBotMemoryManager({
      workspaceIndex: createWorkspaceMarkdownIndex({ embeddingProvider: null }),
      resolveBotMeta: (id) => (id === botId ? { projectPath, name: '外部解耦 Bot', status: 'active' } : null),
      externalProviders: [fullExternal],
    });

    try {
      const r1 = await manager.retain({
        botId,
        tier: 'semantic',
        category: 'decision',
        content: 'EXT_RULE_V1: 缓存一致性旧策略使用双写延迟双删',
        importance: 4,
      });

      // Superseding r1 notifies external `invalidate(r1.recordId)` in addition to `retain(r2)`.
      const r2 = await manager.retain({
        botId,
        tier: 'semantic',
        category: 'decision',
        content: 'EXT_RULE_V2: 缓存一致性新策略统一走 Binlog 订阅失效',
        importance: 5,
        supersedesRecordId: r1.record.recordId,
      });
      assert.ok(
        invalidatedTargets.includes(r1.record.recordId),
        'superseding a record must notify external provider invalidate() for the old recordId',
      );

      // Simulate external provider missing an explicit delete while offline -> local tombstone MUST block zombie hit!
      simulateOfflineMissedDelete = true;
      await manager.invalidate({
        botId,
        targetRecordId: r2.record.recordId,
      });
      assert.equal(retainedExternal.has(r2.record.recordId), true, 'external map still holds stale record');

      const controller = new AbortController();
      const hitsAfterTombstone = await manager.recall({
        botId,
        query: '缓存一致性',
        limit: 5,
        signal: controller.signal,
      });
      assert.equal(sawRecallSignal, true, 'recall() must forward AbortSignal to external providers');
      assert.equal(
        hitsAfterTombstone.some((h) => h.recordId === r2.record.recordId),
        false,
        'local tombstones must filter out stale invalidated records returned by external providers',
      );
    } finally {
      manager.close();
    }
  });
});

test('BotMemoryManager external recall sub-timeout preserves local hits when an external provider is slow', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const botId = 'bot-external-subtimeout';
    let slowExternalAborted = false;
    const slowExternal: BotExternalMemoryProvider = {
      id: 'slow-qmd',
      recall: (_input, signal) => new Promise((resolve) => {
        const timer = setTimeout(() => {
          resolve([{
            recordId: 'qmd:slow:note.md#12345678',
            tier: 'semantic',
            category: 'experience',
            content: 'TOO_LATE_EXTERNAL_HIT',
            importance: 3,
            score: 0.85,
            recordedAtMs: Date.now(),
          }]);
        }, 1_500);
        signal?.addEventListener('abort', () => {
          slowExternalAborted = true;
          clearTimeout(timer);
          resolve([]);
        }, { once: true });
      }),
    };

    const manager = createBotMemoryManager({
      workspaceIndex: createWorkspaceMarkdownIndex({ embeddingProvider: null }),
      resolveBotMeta: (id) => (id === botId ? { projectPath, name: '子超时 Bot', status: 'active' } : null),
      externalProviders: [slowExternal],
      externalRecallTimeoutMs: 200,
    });

    try {
      await manager.retain({
        botId,
        tier: 'semantic',
        category: 'decision',
        content: 'LOCAL_FAST_SURVIVOR: 慢外部知识库超时时必须完整保留本仓高频决策',
        importance: 5,
      });

      const outerController = new AbortController();
      const outerTimer = setTimeout(() => outerController.abort(), 1_200);
      const startedAt = Date.now();
      try {
        const hits = await manager.recall({
          botId,
          query: '慢外部知识库超时 本仓高频决策',
          limit: 5,
          signal: outerController.signal,
        });
        const elapsedMs = Date.now() - startedAt;
        assert.equal(outerController.signal.aborted, false, 'outer 1200ms budget must not fire');
        assert.equal(slowExternalAborted, true, 'slow external provider must be aborted by sub-timeout');
        assert.ok(elapsedMs < 900, `recall should finish near sub-timeout, took ${elapsedMs}ms`);
        assert.ok(
          hits.some((h) => h.content.includes('LOCAL_FAST_SURVIVOR')),
          'local ledger hit must be preserved when slow external provider times out',
        );
        assert.equal(
          hits.some((h) => h.content.includes('TOO_LATE_EXTERNAL_HIT')),
          false,
        );
      } finally {
        clearTimeout(outerTimer);
      }
    } finally {
      manager.close();
    }
  });
});

test('BotMemoryManager honors per-provider recallTimeoutMs independently', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const botId = 'bot-per-provider-timeout';

    let fastProviderAborted = false;
    const fastProvider: BotExternalMemoryProvider = {
      id: 'fast-timeout-provider',
      recallTimeoutMs: 180,
      recall: (_input, signal) => new Promise((resolve) => {
        signal?.addEventListener('abort', () => {
          fastProviderAborted = true;
          resolve([]);
        }, { once: true });
      }),
    };

    const slowProvider: BotExternalMemoryProvider = {
      id: 'slow-provider',
      recallTimeoutMs: 900,
      recall: (_input, signal) => new Promise((resolve) => {
        const timer = setTimeout(() => resolve([{
          recordId: 'ext:slow-provider:hit-1',
          tier: 'semantic',
          category: 'decision',
          content: 'SLOW_PROVIDER_HIT',
          importance: 4,
          score: 0.84,
          recordedAtMs: Date.now(),
        }]), 320);
        signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          resolve([]);
        }, { once: true });
      }),
    };

    const manager = createBotMemoryManager({
      workspaceIndex: createWorkspaceMarkdownIndex({ embeddingProvider: null }),
      resolveBotMeta: (id) => (id === botId ? { projectPath, name: '独立超时 Bot', status: 'active' } : null),
      externalProviders: [fastProvider, slowProvider],
    });

    try {
      await manager.retain({
        botId,
        tier: 'semantic',
        category: 'decision',
        content: 'LOCAL_COMPANION_FACT: 本地事实与慢速外部知识库结果共存',
        importance: 5,
      });

      const hits = await manager.recall({
        botId,
        query: '外部知识库超时 本地事实',
        limit: 5,
      });

      assert.equal(fastProviderAborted, true, '180ms external provider must time out independently');
      assert.ok(
        hits.some((h) => h.content.includes('SLOW_PROVIDER_HIT')),
        '900ms external provider taking 320ms must NOT be aborted by the 180ms provider timeout',
      );
      assert.ok(
        hits.some((h) => h.content.includes('LOCAL_COMPANION_FACT')),
        'local ledger hit must also be returned',
      );
    } finally {
      manager.close();
    }
  });
});

test('QmdExternalMemoryProvider: maps qmd /query hits with stable recordId, score discount/cap, truncation, self-loop filtering, episodic short-circuit, read-only guarantee, and local tombstone suppression', async () => {
  await withIsolatedHybridEnv(async ({ projectPath }) => {
    const botId = 'bot-qmd-adapter';
    const capturedRequests: Array<{ url: string; method: string; auth: string | null; body: Record<string, unknown> }> = [];
    let snippetVariant = '使用 `launchd` 单飞锁运行 `qmd update && qmd embed`，避免 Mac mini 16GB 统一内存峰值抖动。\n```bash\nqmd update\n```\n' + '补充说明。'.repeat(60);

    const qmdProvider = createQmdExternalMemoryProvider({
      baseUrl: 'http://127.0.0.1:8181/',
      collections: ['ingest-kb', 'shared-runbooks', 'shared-specs'],
      searchMode: 'hybrid',
      timeoutMs: 600,
      scoreDiscount: 0.95, // Deliberately high to verify hard cap at 0.88.
      apiKey: 'qmd-local-secret',
      fetchImpl: (async (url, init) => {
        const headers = new Headers(init?.headers);
        const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
        capturedRequests.push({
          url: String(url),
          method: init?.method ?? 'GET',
          auth: headers.get('authorization'),
          body,
        });
        return new Response(
          JSON.stringify({
            results: [
              {
                file: 'qmd://ingest-kb/notes/qmd-memory-budget.md',
                title: 'QMD 内存预算策略',
                snippet: snippetVariant,
                score: 1.0,
                mtimeMs: 1_766_400_000_000,
              },
              {
                file: 'qmd://shared-specs/arch/api-error.md',
                title: 'QMD 内存预算与错误码规范',
                snippet: '所有接口错误统一封装为 AppError 并返回结构化 error.code。',
                score: 0.8,
                mtimeMs: 1_766_300_000_000,
              },
              {
                // Self-loop hit pointing inside current projectPath -> MUST be dropped.
                file: 'qmd://ingest-kb/self-loop.md',
                absPath: path.join(projectPath, 'MEMORY.md'),
                title: '本仓自环命中',
                snippet: 'SELF_LOOP_SHOULD_NOT_APPEAR',
                score: 0.99,
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } },
        );
      }) as typeof fetch,
    });

    assert.equal(qmdProvider.id, 'qmd');
    assert.equal(qmdProvider.retain, undefined, 'QMD provider must be strictly read-only (no retain)');
    assert.equal(qmdProvider.invalidate, undefined, 'QMD provider must be strictly read-only (no invalidate)');

    // Episodic-only recall must short-circuit without firing any HTTP request.
    const episodicHits = await qmdProvider.recall({
      botId,
      projectPath,
      query: 'QMD 内存预算',
      tiers: ['episodic'],
      limit: 5,
      nowMs: 1_766_500_000_000,
    });
    assert.deepEqual(episodicHits, []);
    assert.equal(capturedRequests.length, 0);

    // Semantic / unfiltered recall queries POST /query with lex+vec, rerank=false, and collection whitelist.
    const firstHits = await qmdProvider.recall({
      botId,
      projectPath,
      query: 'QMD 内存预算',
      limit: 5,
      nowMs: 1_766_500_000_000,
    });
    assert.equal(capturedRequests.length, 1);
    assert.equal(capturedRequests[0]?.url, 'http://127.0.0.1:8181/query');
    assert.equal(capturedRequests[0]?.method, 'POST');
    assert.equal(capturedRequests[0]?.auth, 'Bearer qmd-local-secret');
    assert.deepEqual(capturedRequests[0]?.body.searches, [
      { type: 'lex', query: 'QMD 内存预算' },
      { type: 'vec', query: 'QMD 内存预算' },
    ]);
    assert.equal(capturedRequests[0]?.body.rerank, false);
    assert.deepEqual(capturedRequests[0]?.body.collections, ['ingest-kb', 'shared-runbooks', 'shared-specs']);

    // Self-loop hit dropped -> 2 hits remain.
    assert.equal(firstHits.length, 2);
    const primaryHit = firstHits[0]!;
    assert.match(primaryHit.recordId, /^qmd:ingest-kb:notes\/qmd-memory-budget\.md#[0-9a-f]{8}$/);
    assert.equal(primaryHit.tier, 'semantic');
    assert.equal(primaryHit.category, 'experience');
    assert.equal(primaryHit.importance, 3);
    assert.equal(primaryHit.score, 0.88, 'discounted score must be capped at 0.88');
    assert.equal(primaryHit.evidenceNote, 'qmd://ingest-kb/notes/qmd-memory-budget.md');
    assert.equal(primaryHit.recordedAtMs, 1_766_400_000_000);
    assert.ok(primaryHit.content.startsWith('[QMD 内存预算策略] '));
    assert.ok(!primaryHit.content.includes('```'), 'fenced code blocks must be stripped');
    assert.ok(primaryHit.content.length <= 220, `content must be <= 220 chars, got ${primaryHit.content.length}`);

    const specHit = firstHits[1]!;
    assert.equal(specHit.category, 'decision', 'shared-specs collection maps to decision category');
    assert.equal(specHit.score, 0.76);

    // Minor body edit with same path & title keeps identical recordId for session dedup stability.
    snippetVariant = '微调正文：使用 launchd 单飞锁增量建索。';
    const secondHits = await qmdProvider.recall({
      botId,
      projectPath,
      query: 'QMD 内存预算',
      limit: 5,
      nowMs: 1_766_500_000_000,
    });
    assert.equal(secondHits[0]?.recordId, primaryHit.recordId);

    // Manager integration: retain + invalidate never send HTTP writes to QMD, and local tombstone blocks invalidated qmd hit.
    const manager = createBotMemoryManager({
      workspaceIndex: createWorkspaceMarkdownIndex({ embeddingProvider: null }),
      resolveBotMeta: (id) => (id === botId ? { projectPath, name: 'QMD Bot', status: 'active' } : null),
      externalProviders: [qmdProvider],
    });
    try {
      const requestCountBeforeWrites = capturedRequests.length;
      await manager.retain({
        botId,
        tier: 'semantic',
        category: 'decision',
        content: 'LOCAL_QMD_COMPANION: 本仓强制要求单飞锁保护本地索引',
        importance: 5,
      });
      await manager.invalidate({
        botId,
        targetRecordId: primaryHit.recordId,
      });
      assert.equal(
        capturedRequests.length,
        requestCountBeforeWrites,
        'read-only QMD provider must not receive any HTTP requests on retain/invalidate',
      );

      const recalled = await manager.recall({
        botId,
        query: 'QMD 内存预算',
        limit: 5,
      });
      assert.equal(
        recalled.some((h) => h.recordId === primaryHit.recordId),
        false,
        'invalidated qmd recordId must be filtered by local tombstones',
      );
      assert.equal(
        recalled.some((h) => h.recordId === specHit.recordId),
        true,
        'non-invalidated qmd hit must remain visible',
      );
    } finally {
      manager.close();
    }

    // Unknown response shape fails open cleanly.
    const unknownShapeProvider = createQmdExternalMemoryProvider({
      baseUrl: 'http://127.0.0.1:8181',
      fetchImpl: (async () => new Response(JSON.stringify({ unexpected: true }), { status: 200 })) as typeof fetch,
    });
    const unknownHits = await unknownShapeProvider.recall({
      botId,
      projectPath,
      query: 'unknown shape',
      limit: 3,
      nowMs: Date.now(),
    });
    assert.deepEqual(unknownHits, []);

    // Env factory returns null when unset and constructs provider when CLOUDCLI_BOT_QMD_URL is configured.
    assert.equal(createEnvQmdExternalMemoryProvider(), null);
    process.env.CLOUDCLI_BOT_QMD_URL = 'http://127.0.0.1:8181';
    process.env.CLOUDCLI_BOT_QMD_COLLECTIONS = 'ingest-kb, shared-runbooks';
    process.env.CLOUDCLI_BOT_QMD_SEARCH_MODE = 'lex';
    process.env.CLOUDCLI_BOT_QMD_TIMEOUT_MS = '550';
    process.env.CLOUDCLI_BOT_QMD_SCORE_DISCOUNT = '0.8';
    const envQmd = createEnvQmdExternalMemoryProvider();
    assert.ok(envQmd);
    assert.equal(envQmd.id, 'qmd');
  });
});

test('QmdExternalMemoryProvider qmd 2.9+ protocol hardening: sanitizes multiline/quote/flag queries, decomposes Chinese sentences into multi-lex searches, strips line numbers/diff hunks/frontmatter, decodes URI paths, reads metadata.type, and dampens low-coverage lex rank-1 noise', async () => {
  assert.equal(
    sanitizeQmdQueryText('git branch -d "feat\n--force"  测试'),
    'git branch d feat force 测试',
  );

  const capturedBodies: Array<Record<string, unknown>> = [];
  const lexProvider = createQmdExternalMemoryProvider({
    baseUrl: 'http://127.0.0.1:8181',
    collections: ['nexus-kb'],
    searchMode: 'lex',
    fetchImpl: (async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      capturedBodies.push(body);
      return new Response(
        JSON.stringify({
          results: [
            {
              docid: '#c9e676',
              file: 'qmd://nexus-kb/summaries/2026-11-11T0747%2B0800_agent-memory.md',
              title: 'Agent 记忆系统架构',
              score: 1.0,
              line: 21,
              metadata: { type: 'decision' },
              snippet: [
                '21: @@ -20,4 @@ (19 before, 36 after)',
                '22: ---',
                '23: id: "wiki-concepts-AgentMemorySystem"',
                '24: title: "Agent 记忆系统架构"',
                '25: ## 定义',
                '26: Agent 通过四层分层记忆与工作区账本实现跨会话延续。',
              ].join('\n'),
            },
            {
              docid: '#999999',
              file: 'qmd://nexus-kb/log.md',
              title: '知识库变更日志',
              score: 1.0,
              line: 2,
              snippet: '2: @@ -1,4 @@ (0 before, 10 after)\n3: - [摄入] 新增一条无关记录',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch,
  });

  // 1. Natural Chinese sentence with newline/quote/flag -> sanitized & decomposed into 2..4 lex queries.
  const hits = await lexProvider.recall({
    botId: 'bot-qmd-hardening',
    projectPath: null,
    query: '帮我排查一下 "Agent\n记忆系统架构设计" -v',
    limit: 5,
    nowMs: 1_766_500_000_000,
  });

  assert.equal(capturedBodies.length, 1);
  const searches = capturedBodies[0]?.searches as Array<{ type: string; query: string }>;
  assert.ok(Array.isArray(searches) && searches.length >= 2 && searches.length <= 4);
  for (const s of searches) {
    assert.equal(s.type, 'lex');
    assert.doesNotMatch(s.query, /[\r\n"]/);
    assert.doesNotMatch(s.query, /(^|\s)-/);
  }

  assert.equal(hits.length, 2);
  const matched = hits[0]!;
  assert.equal(matched.category, 'decision', 'metadata.type=decision maps to decision');
  assert.equal(
    matched.evidenceNote,
    'qmd://nexus-kb/summaries/2026-11-11T0747+0800_agent-memory.md',
    'percent-encoded qmd:// path must be decoded cleanly',
  );
  assert.doesNotMatch(matched.content, /@@\s+-\d+/);
  assert.doesNotMatch(matched.content, /\b21:|25:|26:/);
  assert.doesNotMatch(matched.content, /wiki-concepts-AgentMemorySystem/);
  assert.match(matched.content, /^\[Agent 记忆系统架构\] 定义 Agent 通过四层分层记忆与工作区账本实现跨会话延续。$/);
  assert.ok(matched.score >= 0.5, `relevant hit should stay >= 0.50 for auto-recall, got ${matched.score}`);

  const irrelevant = hits[1]!;
  assert.ok(
    irrelevant.score < 0.5,
    `zero-coverage lex rank-1 noise must be dampened below 0.50, got ${irrelevant.score}`,
  );

  // 2. Degenerate single-character query ("的") must stay below 0.50 auto-recall threshold.
  const degenerateHits = await lexProvider.recall({
    botId: 'bot-qmd-hardening',
    projectPath: null,
    query: '的',
    limit: 3,
    nowMs: 1_766_500_000_000,
  });
  for (const hit of degenerateHits) {
    assert.ok(hit.score <= 0.35, `degenerate query hit should be capped <= 0.35, got ${hit.score}`);
  }

  // 3. Hybrid mode (rerank: false) dampens zero-overlap vec-only KNN chitchat hits below 0.50
  //    while preserving frontmatter type/tags fallback clues when snippet only contains YAML header.
  const hybridProvider = createQmdExternalMemoryProvider({
    baseUrl: 'http://127.0.0.1:8181',
    collections: ['nexus-kb'],
    searchMode: 'hybrid',
    fetchImpl: (async () => new Response(
      JSON.stringify({
        results: [
          {
            file: 'qmd://nexus-kb/concepts/ProgressiveTokenDisclosure.md',
            title: '渐进式 Token 披露',
            score: 1.0,
            line: 1,
            snippet: [
              '1: @@ -1,3 @@ (0 before, 37 after)',
              '2: ---',
              '3: id: "wiki-concepts-ProgressiveTokenDisclosure"',
              '4: title: "渐进式 Token 披露"',
              '5: type: "concept"',
              '6: tags: ["token", "context"]',
            ].join('\n'),
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch,
  });

  const unrelatedHybridHits = await hybridProvider.recall({
    botId: 'bot-qmd-hardening',
    projectPath: null,
    query: '今天晚上吃红烧肉还是清蒸鲈鱼比较好',
    limit: 3,
    nowMs: 1_766_500_000_000,
  });
  assert.equal(unrelatedHybridHits.length, 1);
  assert.ok(
    unrelatedHybridHits[0]!.score < 0.5,
    `zero-overlap hybrid vec-only hit must stay < 0.50 for auto-recall safety, got ${unrelatedHybridHits[0]!.score}`,
  );
  assert.equal(
    unrelatedHybridHits[0]!.content,
    '[渐进式 Token 披露] (concept · tags: token, context)',
  );
});

test('QmdExternalMemoryProvider backfills lead prose via /mcp get when /query snippet lands inside YAML frontmatter, caches it, and fails open on error', async () => {
  let mcpGetCalls = 0;
  const createProvider = () => createQmdExternalMemoryProvider({
    baseUrl: 'http://127.0.0.1:8181',
    collections: ['nexus-kb'],
    searchMode: 'hybrid',
    timeoutMs: 600,
    fetchImpl: (async (input, init) => {
      const url = String(input);
      if (url.endsWith('/query')) {
        return new Response(JSON.stringify({
          results: [
            {
              file: 'qmd://nexus-kb/concepts/AgentMemorySystem.md',
              title: 'Agent 记忆系统架构',
              score: 1.0,
              snippet: '8: @@ -7,4 @@ (6 before, 55 after)\n9: derived_from:\n10:   - "raw/articles/openclaw-vs-hermes.md"\n11: tags:\n12:   - "agent"',
            },
            {
              file: 'qmd://nexus-kb/concepts/BrokenDoc.md',
              title: '损坏条目',
              score: 0.7,
              snippet: '1: ---\n2: type: "concept"\n3: ---',
            },
          ],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
      if (url.endsWith('/mcp')) {
        mcpGetCalls += 1;
        const body = JSON.parse(String(init?.body ?? '{}')) as {
          params?: { arguments?: { file?: string } };
        };
        const file = body.params?.arguments?.file ?? '';
        if (file === 'qmd://nexus-kb/concepts/AgentMemorySystem.md') {
          const md = [
            '<!-- Context: Nexus KB wiki -->',
            '',
            '---',
            'id: "wiki-concepts-AgentMemorySystem"',
            'title: "Agent 记忆系统架构"',
            'type: "concept"',
            '---',
            '',
            '# Agent 记忆系统架构',
            '',
            '## 定义',
            '两种代表性架构：OpenClaw 的插件槽位式 vs Hermes 的三层可编排式。',
            '',
            '## 详细对比',
            'OpenClaw 将记忆抽象为可替换插件，支持 lossless-claw DAG 压缩与 SQLite 持久化存储。',
            'Hermes 采用内置静态快照、外部 MemoryProvider 与技能自进化三层可编排架构。',
          ].join('\n');
          return new Response(
            `event: message\ndata: ${JSON.stringify({
              jsonrpc: '2.0',
              id: 1,
              result: {
                content: [{ type: 'resource', resource: { uri: file, text: md } }],
              },
            })}\n\n`,
            { status: 200, headers: { 'content-type': 'text/event-stream' } },
          );
        }
        // Second doc fails to fetch -> must fail-open to frontmatter clue fallback.
        return new Response('Upstream error', { status: 500 });
      }
      return new Response('Not Found', { status: 404 });
    }) as typeof fetch,
  });

  const provider = createProvider();
  try {
    const hits1 = await provider.recall({
      botId: 'bot-1',
      projectPath: '/tmp/other-workspace',
      query: 'OpenClaw 和 Hermes 记忆系统差异',
      limit: 5,
      nowMs: Date.now(),
    });
    assert.equal(hits1.length, 2);
    assert.equal(mcpGetCalls, 2);
    assert.match(hits1[0]!.content, /OpenClaw 的插件槽位式 vs Hermes 的三层可编排式/);
    assert.ok(hits1[0]!.score >= 0.65, `backfilled prose should restore high coverage score, got ${hits1[0]!.score}`);
    assert.equal(hits1[1]!.content, '[损坏条目] (concept)');

    // Second recall hits lead-body cache for AgentMemorySystem.md (only BrokenDoc retries).
    const hits2 = await provider.recall({
      botId: 'bot-1',
      projectPath: '/tmp/other-workspace',
      query: 'OpenClaw 和 Hermes 记忆系统差异',
      limit: 5,
      nowMs: Date.now(),
    });
    assert.equal(mcpGetCalls, 3, 'cached lead body must not trigger a duplicate /mcp get');
    assert.match(hits2[0]!.content, /OpenClaw 的插件槽位式/);

    // Explicit readDocument enforces allowlist, traversal/encoding checks, and line-aligned maxChars truncation.
    const doc = await provider.readDocument?.({
      uri: 'qmd://nexus-kb/concepts/AgentMemorySystem.md',
      projectPath: '/tmp/other-workspace',
      fromLine: 1,
      maxLines: 50,
      maxChars: 1000,
    });
    assert.ok(doc);
    assert.equal(doc.uri, 'qmd://nexus-kb/concepts/AgentMemorySystem.md');
    assert.equal(doc.truncated, false);
    assert.match(doc.content, /OpenClaw 的插件槽位式/);

    const truncatedDoc = await provider.readDocument?.({
      uri: 'qmd://nexus-kb/concepts/AgentMemorySystem.md',
      projectPath: '/tmp/other-workspace',
      fromLine: 1,
      maxLines: 50,
      maxChars: 200,
    });
    assert.ok(truncatedDoc);
    assert.equal(truncatedDoc.truncated, true);
    assert.ok(truncatedDoc.content.length <= 200);
    assert.equal(truncatedDoc.returnedLines, truncatedDoc.content.split('\n').length);
    assert.ok(truncatedDoc.returnedLines < doc.returnedLines);

    const localUri = 'kb://guides/example.md';
    const localDocument = {
      uri: localUri,
      content: 'Local guide',
      fromLine: 1,
      returnedLines: 1,
      truncated: false,
    };
    const localProvider: BotExternalMemoryProvider = {
      id: 'local-kb',
      recall: async () => [],
      readDocument: async ({ uri }) => uri === localUri ? localDocument : null,
    };
    const callsBeforeForeignRead = mcpGetCalls;
    assert.equal(await provider.readDocument!({ uri: 'file:///tmp/example.md', projectPath: null }), null);
    assert.equal(mcpGetCalls, callsBeforeForeignRead);

    for (const qmdFirst of [true, false]) {
      const qmd = createProvider();
      const manager = createBotMemoryManager({
        externalProviders: qmdFirst ? [qmd, localProvider] : [localProvider, qmd],
        resolveBotMeta: () => null,
      });
      try {
        const callsBeforeLocalRead: number = mcpGetCalls;
        assert.deepEqual(await manager.readExternalDocument({ botId: 'uri-routing', uri: localUri }), localDocument);
        assert.equal(mcpGetCalls, callsBeforeLocalRead);
        const qmdDocument = await manager.readExternalDocument({ botId: 'uri-routing', uri: doc.uri });
        assert.equal(qmdDocument?.uri, doc.uri);
        assert.equal(mcpGetCalls, callsBeforeLocalRead + 1);
      } finally {
        manager.close();
      }
    }

    await assert.rejects(
      () => provider.readDocument!({ uri: 'qmd:nexus-kb/doc.md', projectPath: null }),
      { code: 'INVALID_QMD_URI' },
    );
    await assert.rejects(
      () => provider.readDocument!({ uri: 'qmd://nexus-kb/../../secret.md', projectPath: null }),
      /Path traversal/,
    );
    await assert.rejects(
      () => provider.readDocument!({ uri: 'qmd://nexus-kb/%2e%2e/secret.md', projectPath: null }),
      /Path traversal/,
    );
    await assert.rejects(
      () => provider.readDocument!({ uri: 'qmd://nexus-kb/%252e%252e/secret.md', projectPath: null }),
      /Path traversal/,
    );
    await assert.rejects(
      () => provider.readDocument!({ uri: 'qmd://nexus-kb/doc%00.md', projectPath: null }),
      /Path traversal|Invalid/,
    );
    await assert.rejects(
      () => provider.readDocument!({ uri: 'qmd://nexus%5ckb/doc.md', projectPath: null }),
      /Invalid collection/,
    );
    await assert.rejects(
      () => provider.readDocument!({ uri: 'qmd://nexus-kb/%ZZ.md', projectPath: null }),
      /Malformed percent-encoding/,
    );
    await assert.rejects(
      () => provider.readDocument!({ uri: 'qmd://other-kb/doc.md', projectPath: null }),
      /allowlist/,
    );
  } finally {
    provider.close?.();
  }
});

test('QMD filters unexpected collections before backfill and reserves time for local hits', async () => {
  let reads = 0;
  const provider = createQmdExternalMemoryProvider({
    baseUrl: 'http://localhost',
    collections: ['allowed'],
    timeoutMs: 1500,
    fetchImpl: async (url) => {
      if (!String(url).endsWith('/query')) {
        reads++;
        return new Response(null, { status: 404 });
      }
      return Response.json([
        { file: 'qmd://allowed/test.md', title: 'test', snippet: 'test body', score: 1 },
        { file: 'qmd://other/test.md', title: 'other', snippet: '---\ntype: concept\n---', score: 1 },
      ]);
    },
  });
  const hits = await provider.recall({ botId: 'test', projectPath: null, query: 'test', limit: 5, nowMs: Date.now() });
  assert.equal(reads, 0);
  assert.deepEqual(hits.map(hit => hit.evidenceNote), ['qmd://allowed/test.md']);
  assert.equal(provider.recallTimeoutMs, 1000);
});

test('slow QMD backfill preserves complete hits and metadata before the outer deadline', async () => {
  const provider = createQmdExternalMemoryProvider({
    baseUrl: 'http://localhost',
    timeoutMs: 300,
    fetchImpl: async (url, init) => {
      if (String(url).endsWith('/query')) {
        return Response.json([
          { file: 'qmd://kb/test.md', title: 'test', snippet: 'test body', score: 1 },
          { file: 'qmd://kb/slow.md', title: 'slow', snippet: '1: ---\n2: type: "concept"\n3: ---', score: 1 },
        ]);
      }
      return new Promise<Response>((_, reject) => {
        init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true });
      });
    },
  });
  const outer = new AbortController();
  const timer = setTimeout(() => outer.abort(), 300);
  try {
    const hits = await provider.recall({ botId: 'test', projectPath: null, query: 'test', limit: 5, nowMs: Date.now() }, outer.signal);
    assert.equal(outer.signal.aborted, false);
    assert.equal(hits.length, 2);
    assert.ok(hits.some(hit => hit.content === '[slow] (concept)'));
  } finally {
    clearTimeout(timer);
  }
});

test('QMD caps automatic recall without shortening explicit document reads', async (t) => {
  const timeout = t.mock.method(AbortSignal, 'timeout');
  const provider = createQmdExternalMemoryProvider({
    baseUrl: 'http://localhost',
    timeoutMs: 5000,
    fetchImpl: async () => new Response(null, { status: 404 }),
  });
  assert.equal(provider.recallTimeoutMs, 1000);
  await provider.readDocument!({ uri: 'qmd://kb/test.md', projectPath: null });
  assert.equal(timeout.mock.calls[0]?.arguments[0], 5000);
});
