import assert from 'node:assert/strict';
import fs, { existsSync } from 'node:fs';
import { appendFile, mkdir, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import type { BotWorkspaceMarkdownIndex } from '@/shared/types.js';
import { AppError, isExistingDirectory } from '@/shared/utils.js';

import { createBotMemoryManager } from '../bot-memory-manager.service.js';
import { botWorkspaceStore, getBotLedgerPath, getBotMemoryFilePath } from '../bot-workspace.store.js';
import {
  createWorkspaceMarkdownIndex,
  getBotKnowledgeDirPath,
  getBotWorkspaceIndexDbPath,
} from '../markdown-hybrid-index.service.js';

// These tests exercise local recall in an isolated node:test process.
for (const key of Object.keys(process.env)) {
  if (key.startsWith('CLOUDCLI_BOT_QMD_') || key.startsWith('CLOUDCLI_BOT_EMBEDDING_')) {
    delete process.env[key];
  }
}

async function withTempWorkspaceDir(runTest: (rootDir: string) => void | Promise<void>): Promise<void> {
  const rootDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bot-memory-'));
  try {
    await runTest(rootDir);
  } finally {
    await rm(rootDir, { recursive: true, force: true });
  }
}

test('SQLite FTS5 recalls Chinese and English memories with strict per-workspace isolation and filters', async () => {
  await withTempWorkspaceDir(async (rootDir) => {
    const releaseDir = path.join(rootDir, 'ws-release');
    const patrolDir = path.join(rootDir, 'ws-patrol');
    await mkdir(releaseDir, { recursive: true });
    await mkdir(patrolDir, { recursive: true });

    const workspaces: Record<string, string> = {
      'bot-release': releaseDir,
      'bot-patrol': patrolDir,
    };
    const manager = createBotMemoryManager({
      resolveProjectPath: (id) => workspaces[id] ?? null,
    });
    const nowMs = Date.UTC(2026, 11, 20, 12, 0, 0);

    try {
      const r1 = await manager.retain({
        botId: 'bot-release',
        tier: 'semantic',
        category: 'decision',
        content: '发布检查必须先核对数据库迁移回滚脚本是否幂等',
        importance: 5,
        tags: ['release', 'migration'],
        sourceSessionId: 'sess-r1',
        whenCondition: '每次发布数据库变更前',
        evidenceNote: 'PR #42',
        nowMs,
      });

      await manager.retain({
        botId: 'bot-release',
        tier: 'episodic',
        category: 'observation',
        content: 'Staging websocket heartbeat timeout spiked after proxy deploy',
        importance: 3,
        tags: ['websocket', 'staging'],
        sourceSessionId: 'sess-r2',
        nowMs: nowMs - 2 * 24 * 60 * 60 * 1000,
      });

      // Second Bot in the same directory must stay strictly isolated.
      await manager.retain({
        botId: 'bot-patrol',
        tier: 'semantic',
        category: 'decision',
        content: '测试巡检发现数据库迁移脚本在测试库有锁等待',
        importance: 5,
        tags: ['patrol'],
        sourceSessionId: 'sess-p1',
        nowMs,
      });

      // Unspaced Chinese phrase recall.
      const zhHits = await manager.recall({
        botId: 'bot-release',
        query: '数据库迁移',
        nowMs,
      });
      assert.equal(zhHits.length, 1);
      assert.equal(zhHits[0]?.recordId, r1.record.recordId);
      assert.equal(zhHits[0]?.sourceSessionId, 'sess-r1');

      // English keyword recall.
      const enHits = await manager.recall({
        botId: 'bot-release',
        query: 'heartbeat timeout',
        nowMs,
      });
      assert.equal(enHits.length, 1);
      assert.match(enHits[0]!.content, /websocket heartbeat timeout/i);

      // Empty query falls back to importance/recency ranking with tier filtering.
      const fallbackHits = await manager.recall({
        botId: 'bot-release',
        query: '',
        tiers: ['semantic'],
        nowMs,
      });
      assert.equal(fallbackHits.length, 1);
      assert.equal(fallbackHits[0]?.recordId, r1.record.recordId);

      // Cross-bot isolation: patrol Bot only sees its own memory.
      const patrolHits = await manager.recall({
        botId: 'bot-patrol',
        query: '数据库迁移',
        nowMs,
      });
      assert.equal(patrolHits.length, 1);
      assert.match(patrolHits[0]!.content, /测试巡检/);
    } finally {
      manager.close();
    }
  });
});

test('AC-5: invalidated and superseded memories never resurrect after crash, tail corruption, restart, or full rebuild', async () => {
  await withTempWorkspaceDir(async (workspaceDir) => {
    const botId = 'bot-ac5';
    const ledgerPath = getBotLedgerPath(workspaceDir);
    const indexDbPath = getBotWorkspaceIndexDbPath(workspaceDir);
    const nowMs = Date.UTC(2026, 11, 20, 14, 0, 0);
    const resolveProjectPath = (id: string) => (id === botId ? workspaceDir : null);

    const manager1 = createBotMemoryManager({ resolveProjectPath });
    const v1 = await manager1.retain({
      botId,
      tier: 'semantic',
      category: 'decision',
      content: '旧规则：允许直接跳过冒烟测试上线',
      importance: 5,
      nowMs,
    });

    // Single-event atomic replacement: v2 supersedes v1 in one ledger line.
    const v2 = await manager1.retain({
      botId,
      tier: 'semantic',
      category: 'decision',
      content: '新规则：上线前必须通过完整冒烟测试',
      importance: 5,
      supersedesRecordId: v1.record.recordId,
      nowMs: nowMs + 1_000,
    });

    const v3 = await manager1.retain({
      botId,
      tier: 'episodic',
      category: 'observation',
      content: '错误结论：缓存集群已经下线',
      importance: 4,
      nowMs: nowMs + 2_000,
    });

    await manager1.invalidate({
      botId,
      targetRecordId: v3.record.recordId,
      nowMs: nowMs + 3_000,
    });

    // Confirm ledger has exactly 4 atomic lines (v1 upsert, v2 upsert+supersedes, v3 upsert, v3 invalidate).
    const ledgerLines = (await readFile(ledgerPath, 'utf8')).trim().split('\n');
    assert.equal(ledgerLines.length, 4);

    // Simulate process crash right after an incomplete JSON line was partially written at EOF.
    manager1.close();
    await appendFile(ledgerPath, '{"opId":"partial-crash-line","botId":"bot-ac5"', 'utf8');

    // Scenario A: Restart with existing .bot/index.db + truncated tail recovery.
    const manager2 = createBotMemoryManager({ resolveProjectPath });
    const afterCrashHits = await manager2.recall({
      botId,
      query: '冒烟测试',
      nowMs: nowMs + 4_000,
    });
    assert.deepEqual(
      afterCrashHits.map((hit) => hit.recordId),
      [v2.record.recordId],
    );
    assert.deepEqual(
      await manager2.recall({ botId, query: '缓存集群', nowMs: nowMs + 4_000 }),
      [],
    );

    // Subsequent append after tail healing must land cleanly on a newline boundary.
    const v4 = await manager2.retain({
      botId,
      tier: 'episodic',
      category: 'experience',
      content: '崩溃恢复后追加的新记录：缓存集群运行正常',
      importance: 4,
      nowMs: nowMs + 5_000,
    });
    manager2.close();

    // Scenario B: Delete .bot/index.db completely (simulating index loss) and restart.
    await rm(indexDbPath, { force: true });
    await rm(`${indexDbPath}-wal`, { force: true });
    await rm(`${indexDbPath}-shm`, { force: true });

    const manager3 = createBotMemoryManager({ resolveProjectPath });
    try {
      const afterDeleteRecall = await manager3.recall({
        botId,
        query: '冒烟测试',
        nowMs: nowMs + 6_000,
      });
      assert.deepEqual(
        afterDeleteRecall.map((hit) => hit.recordId),
        [v2.record.recordId],
      );

      const cacheRecall = await manager3.recall({
        botId,
        query: '缓存集群',
        nowMs: nowMs + 6_000,
      });
      assert.deepEqual(
        cacheRecall.map((hit) => hit.recordId),
        [v4.record.recordId],
      );

      // Scenario C: Explicit atomic rebuildFromLedger must preserve exact active/invalidated set.
      const rebuilt = await manager3.rebuildFromLedger(botId);
      assert.equal(rebuilt.indexedCount, 2); // Only v2 and v4 remain active.

      const activeList = await manager3.listRecords(botId);
      assert.equal(activeList.total, 2);
      assert.deepEqual(
        activeList.records.map((item) => item.recordId).sort(),
        [v2.record.recordId, v4.record.recordId].sort(),
      );

      const allList = await manager3.listRecords(botId, { includeInvalidated: true });
      assert.equal(allList.total, 4);
      const invalidatedIds = allList.records
        .filter((item) => item.invalidated)
        .map((item) => item.recordId)
        .sort();
      assert.deepEqual(invalidatedIds, [v1.record.recordId, v3.record.recordId].sort());
    } finally {
      manager3.close();
    }
  });
});

test('ledger append success followed by index failure deduplicates cleanly on retry with same opId', async () => {
  await withTempWorkspaceDir(async (workspaceDir) => {
    const botId = 'bot-retry';
    const ledgerPath = getBotLedgerPath(workspaceDir);
    const innerIndex = createWorkspaceMarkdownIndex({ embeddingProvider: null });
    let failNextBatch = true;

    const flakyIndex: BotWorkspaceMarkdownIndex = {
      ...innerIndex,
      async applyCommittedBatch(targetPath, records, nextByteOffset) {
        if (failNextBatch) {
          failNextBatch = false;
          throw new Error('Simulated SQLite index write failure');
        }
        return innerIndex.applyCommittedBatch(targetPath, records, nextByteOffset);
      },
    };

    const manager = createBotMemoryManager({
      workspaceIndex: flakyIndex,
      resolveProjectPath: (id) => (id === botId ? workspaceDir : null),
    });
    try {
      // First attempt: ledger append + fsync succeeds, index batch fails.
      await assert.rejects(
        () => manager.retain({
          botId,
          opId: 'op-idempotent-1',
          tier: 'semantic',
          category: 'preference',
          content: '优先使用 4 空格缩进与严格 TypeScript 类型',
        }),
        /Simulated SQLite index write failure/,
      );

      // Retry with the same opId catches up the committed ledger and returns the original real recordId.
      const retryResult = await manager.retain({
        botId,
        opId: 'op-idempotent-1',
        tier: 'semantic',
        category: 'preference',
        content: '优先使用 4 空格缩进与严格 TypeScript 类型',
      });
      assert.equal(retryResult.deduplicated, true);

      const rawLines = (await readFile(ledgerPath, 'utf8')).trim().split('\n');
      assert.equal(rawLines.length, 1);
      const persisted = JSON.parse(rawLines[0]!) as { recordId: string };
      assert.equal(retryResult.record.recordId, persisted.recordId);

      // Reusing the same opId with a different payload must fail with 409 conflict.
      await assert.rejects(
        () => manager.retain({
          botId,
          opId: 'op-idempotent-1',
          tier: 'semantic',
          category: 'preference',
          content: '篡改后的新内容',
        }),
        (error: unknown) => error instanceof AppError && error.code === 'BOT_MEMORY_OP_CONFLICT' && error.statusCode === 409,
      );

      // Reusing the same opId for a different op (invalidate) must also fail with 409 conflict.
      await assert.rejects(
        () => manager.invalidate({
          botId,
          opId: 'op-idempotent-1',
          targetRecordId: retryResult.record.recordId,
        }),
        (error: unknown) => error instanceof AppError && error.code === 'BOT_MEMORY_OP_CONFLICT' && error.statusCode === 409,
      );

      const hitsBeforeInvalidate = await manager.recall({ botId, query: 'TypeScript' });
      assert.equal(hitsBeforeInvalidate.length, 1);
      assert.equal(hitsBeforeInvalidate[0]?.recordId, retryResult.record.recordId);

      // Invalidating using the recordId returned by the idempotent retry must actually hide the memory.
      await manager.invalidate({
        botId,
        opId: 'op-invalidate-1',
        targetRecordId: retryResult.record.recordId,
      });
      const retryInvalidate = await manager.invalidate({
        botId,
        opId: 'op-invalidate-1',
        targetRecordId: retryResult.record.recordId,
      });
      assert.equal(retryInvalidate.deduplicated, true);
      assert.equal(retryInvalidate.targetRecordId, retryResult.record.recordId);

      const hitsAfterInvalidate = await manager.recall({ botId, query: 'TypeScript' });
      assert.deepEqual(hitsAfterInvalidate, []);
    } finally {
      manager.close();
    }
  });
});

test('short write / zero-progress ledger append fails explicitly without silently losing commits, while multi-chunk writes succeed', async () => {
  await withTempWorkspaceDir(async (workspaceDir) => {
    const botId = 'bot-short-write';
    const ledgerPath = getBotLedgerPath(workspaceDir);
    const resolveProjectPath = (id: string) => (id === botId ? workspaceDir : null);

    // 1) Fault-inject a short write: first write call lands half the buffer, second returns 0 bytesWritten.
    const shortWriteManager = createBotMemoryManager({
      resolveProjectPath,
      openAppendFile: async (filePath) => {
        const real = await open(filePath, 'a+');
        let calls = 0;
        return {
          stat: () => real.stat(),
          async write(buffer, offset = 0, length = buffer.length, position = null) {
            calls += 1;
            if (calls === 1) {
              const half = Math.max(1, Math.floor(length / 2));
              return real.write(buffer, offset, half, position);
            }
            return { bytesWritten: 0 };
          },
          truncate: (len) => real.truncate(len),
          sync: () => real.sync(),
          close: () => real.close(),
        };
      },
    });

    try {
      await assert.rejects(
        () => shortWriteManager.retain({
          botId,
          opId: 'op-short-1',
          tier: 'episodic',
          category: 'observation',
          content: '短写测试内容不应该静默成功',
        }),
        (error: unknown) => error instanceof AppError && error.code === 'BOT_LEDGER_SHORT_WRITE',
      );

      // Ledger was truncated back cleanly and nothing was falsely committed.
      assert.equal(await readFile(ledgerPath, 'utf8'), '');
      assert.deepEqual(await shortWriteManager.recall({ botId, query: '短写' }), []);
    } finally {
      shortWriteManager.close();
    }

    // 2) Multi-chunk partial writes that make steady progress must loop until complete and commit cleanly.
    const chunkedManager = createBotMemoryManager({
      resolveProjectPath,
      openAppendFile: async (filePath) => {
        const real = await open(filePath, 'a+');
        return {
          stat: () => real.stat(),
          write(buffer, offset = 0, length = buffer.length, position = null) {
            const chunk = Math.min(length, 16);
            return real.write(buffer, offset, chunk, position);
          },
          truncate: (len) => real.truncate(len),
          sync: () => real.sync(),
          close: () => real.close(),
        };
      },
    });

    try {
      const committed = await chunkedManager.retain({
        botId,
        opId: 'op-chunked-1',
        tier: 'semantic',
        category: 'decision',
        content: '分片写满后必须完整落盘并可被召回',
      });
      assert.equal(committed.deduplicated, false);
      const hits = await chunkedManager.recall({ botId, query: '分片写满' });
      assert.equal(hits.length, 1);
      assert.equal(hits[0]?.recordId, committed.record.recordId);
    } finally {
      chunkedManager.close();
    }

    // 3) If the workspace index fails to apply the op without throwing, retain rejects as unverified.
    const baseIndex = createWorkspaceMarkdownIndex({ embeddingProvider: null });
    const silentDropIndex: BotWorkspaceMarkdownIndex = {
      ...baseIndex,
      async applyCommittedBatch(_targetPath, _records, _nextOffset) {
        return { appliedCount: 0, skippedDuplicateCount: 0 };
      },
    };
    const unverifiedManager = createBotMemoryManager({
      resolveProjectPath,
      workspaceIndex: silentDropIndex,
    });
    try {
      await assert.rejects(
        () => unverifiedManager.retain({
          botId,
          opId: 'op-unverified-1',
          tier: 'episodic',
          category: 'observation',
          content: '索引静默丢弃时不得返回成功',
        }),
        (error: unknown) => error instanceof AppError && error.code === 'BOT_MEMORY_COMMIT_UNVERIFIED',
      );
    } finally {
      unverifiedManager.close();
    }
  });
});

test('concurrent retain, invalidate, and rebuildFromLedger operations serialize cleanly per workspace', async () => {
  await withTempWorkspaceDir(async (workspaceDir) => {
    const botId = 'bot-concurrent';
    const manager = createBotMemoryManager({
      resolveProjectPath: (id) => (id === botId ? workspaceDir : null),
    });

    try {
      const first = await manager.retain({
        botId,
        tier: 'episodic',
        category: 'observation',
        content: 'Initial item to invalidate during concurrent traffic',
      });

      await Promise.all([
        manager.retain({
          botId,
          tier: 'episodic',
          category: 'observation',
          content: 'Concurrent alpha record',
        }),
        manager.rebuildFromLedger(botId),
        manager.invalidate({
          botId,
          targetRecordId: first.record.recordId,
        }),
        manager.retain({
          botId,
          tier: 'episodic',
          category: 'observation',
          content: 'Concurrent beta record',
        }),
        manager.rebuildFromLedger(botId),
      ]);

      const active = await manager.listRecords(botId);
      assert.equal(active.total, 2);
      assert.equal(
        active.records.some((record) => record.recordId === first.record.recordId),
        false,
      );
    } finally {
      manager.close();
    }
  });
});

test('FTS5 ranks CJK 2/3-gram multi-concept matches, tag weights, and semantic vs episodic decay accurately', async () => {
  await withTempWorkspaceDir(async (workspaceDir) => {
    const botId = 'bot-fts-v3';
    const manager = createBotMemoryManager({
      resolveProjectPath: (id) => (id === botId ? workspaceDir : null),
    });
    const nowMs = Date.UTC(2026, 11, 21, 12, 0, 0);
    const dayMs = 24 * 60 * 60 * 1000;

    try {
      const exactMultiConcept = await manager.retain({
        botId,
        tier: 'semantic',
        category: 'decision',
        content: '每次发布前都必须验证数据库迁移与回滚演练记录',
        tags: ['发布', '数据库', '回滚'],
        importance: 5,
        nowMs: nowMs - 20 * dayMs,
      });

      const weakPartialOverlap = await manager.retain({
        botId,
        tier: 'episodic',
        category: 'observation',
        content: '今天发送了常规发布通知邮件',
        tags: ['通知'],
        importance: 3,
        nowMs: nowMs - 1 * dayMs,
      });

      await manager.retain({
        botId,
        tier: 'episodic',
        category: 'observation',
        content: '临时排查了前端样式边距问题',
        tags: ['样式'],
        importance: 2,
        nowMs: nowMs - 45 * dayMs,
      });

      // Multi-concept unspaced Chinese query falls back to OR and must rank full coverage + 3-gram hit first.
      const multiConceptHits = await manager.recall({
        botId,
        query: '发布数据库回滚',
        nowMs,
      });
      assert.ok(multiConceptHits.length >= 1);
      assert.equal(multiConceptHits[0]?.recordId, exactMultiConcept.record.recordId);
      if (multiConceptHits.length > 1) {
        assert.ok(
          multiConceptHits[0]!.score > multiConceptHits[1]!.score,
          'higher concept coverage + tag weight must strictly outscore partial overlap',
        );
      }

      // Empty query fallback favors high-importance long-lived semantic decision over stale low-importance episodic note.
      const fallback = await manager.recall({
        botId,
        query: '',
        nowMs,
      });
      assert.equal(fallback[0]?.recordId, exactMultiConcept.record.recordId);
      assert.ok(fallback.some((hit) => hit.recordId === weakPartialOverlap.record.recordId));
    } finally {
      manager.close();
    }
  });
});

test('unified .bot/index.db detects legacy schema_version=1 and automatically rebuilds from ledger without resurrecting invalidated records', async () => {
  await withTempWorkspaceDir(async (workspaceDir) => {
    const botId = 'bot-schema-upgrade';
    const nowMs = Date.UTC(2026, 11, 21, 12, 0, 0);
    const resolveProjectPath = (id: string) => (id === botId ? workspaceDir : null);
    const manager1 = createBotMemoryManager({ resolveProjectPath });

    const kept = await manager1.retain({
      botId,
      tier: 'semantic',
      category: 'decision',
      content: '上线前必须跑完数据库连接池压测',
      importance: 5,
      nowMs,
    });
    const stale = await manager1.retain({
      botId,
      tier: 'episodic',
      category: 'observation',
      content: '旧结论：跳过数据库连接池压测即可',
      importance: 4,
      nowMs: nowMs + 1_000,
    });
    await manager1.invalidate({
      botId,
      targetRecordId: stale.record.recordId,
      nowMs: nowMs + 2_000,
    });
    manager1.close();

    // Downgrade schema_version to '1' and strip 3-gram tokens to simulate a pre-v2 index on disk.
    const indexDbPath = getBotWorkspaceIndexDbPath(workspaceDir);
    const rawDb = new Database(indexDbPath);
    rawDb.prepare("UPDATE index_meta SET value = '1' WHERE key = 'schema_version'").run();
    rawDb.prepare("UPDATE memory_fts SET search_tokens = '数据 据库' WHERE record_id = ?").run(kept.record.recordId);
    rawDb.close();

    const manager2 = createBotMemoryManager({ resolveProjectPath });
    try {
      const syncResult = await manager2.syncFromCursor(botId);
      assert.equal(syncResult.rebuilt, true, 'legacy schema_version=1 must trigger automatic atomic rebuild');
      assert.equal(syncResult.appliedCount, 1);

      const hits = await manager2.recall({
        botId,
        query: '数据库连接池',
        nowMs: nowMs + 5_000,
      });
      assert.deepEqual(
        hits.map((hit) => hit.recordId),
        [kept.record.recordId],
      );

      const secondSync = await manager2.syncFromCursor(botId);
      assert.equal(secondSync.rebuilt, false, 'upgraded v2 index must not rebuild redundantly');
    } finally {
      manager2.close();
    }

    const verifiedDb = new Database(indexDbPath, { readonly: true });
    const meta = verifiedDb.prepare("SELECT value FROM index_meta WHERE key = 'schema_version'").get() as { value: string };
    verifiedDb.close();
    assert.equal(meta.value, '5');
  });
});

function rewriteIndexDbToLegacyV4Schema(indexDbPath: string): void {
  const rawDb = new Database(indexDbPath);
  try {
    rawDb.exec(`
      DROP INDEX IF EXISTS idx_memory_records_active_slot;
      CREATE TABLE memory_records_v4 (
        record_id TEXT PRIMARY KEY NOT NULL,
        bot_id TEXT NOT NULL,
        tier TEXT NOT NULL,
        category TEXT NOT NULL,
        content TEXT NOT NULL,
        importance INTEGER NOT NULL,
        tags_json TEXT NOT NULL,
        source_session_id TEXT,
        when_condition TEXT,
        evidence_note TEXT,
        last_op_id TEXT,
        source_type TEXT,
        principal TEXT,
        trust_level TEXT,
        supersedes_record_id TEXT,
        invalidated INTEGER NOT NULL DEFAULT 0,
        invalidated_at_ms INTEGER,
        recorded_at_ms INTEGER NOT NULL,
        embedding_json TEXT,
        embedding_dim INTEGER,
        embedding_model TEXT
      );
      INSERT INTO memory_records_v4 (
        record_id, bot_id, tier, category, content, importance, tags_json,
        source_session_id, when_condition, evidence_note, last_op_id,
        source_type, principal, trust_level, supersedes_record_id,
        invalidated, invalidated_at_ms, recorded_at_ms,
        embedding_json, embedding_dim, embedding_model
      )
      SELECT
        record_id, bot_id, tier, category, content, importance, tags_json,
        source_session_id, when_condition, evidence_note, last_op_id,
        source_type, principal, trust_level, supersedes_record_id,
        invalidated, invalidated_at_ms, recorded_at_ms,
        embedding_json, embedding_dim, embedding_model
      FROM memory_records;
      DROP TABLE memory_records;
      ALTER TABLE memory_records_v4 RENAME TO memory_records;
      CREATE INDEX IF NOT EXISTS idx_memory_records_active_recent
        ON memory_records(invalidated, recorded_at_ms DESC);
      CREATE INDEX IF NOT EXISTS idx_memory_records_tier_category
        ON memory_records(invalidated, tier, category, recorded_at_ms DESC);
    `);
    rawDb.prepare("UPDATE index_meta SET value = '4' WHERE key = 'schema_version'").run();
  } finally {
    rawDb.close();
  }
}

test('real v4 .bot/index.db (missing slot_key/valid_until_ms) upgrades cleanly across recall, getExpiredRecordIds, and syncWorkspaceIndex', async () => {
  // Scenario A: getExpiredRecordIds + recall + slotKey retain on a real v4 index DB.
  await withTempWorkspaceDir(async (workspaceDir) => {
    const botId = 'bot-v4-recall-upgrade';
    const nowMs = Date.UTC(2027, 0, 1, 9, 0, 0);
    const resolveProjectPath = (id: string) => (id === botId ? workspaceDir : null);
    const manager1 = createBotMemoryManager({ resolveProjectPath });

    const kept = await manager1.retain({
      botId,
      tier: 'semantic',
      category: 'decision',
      content: '发布前必须通过数据库迁移兼容性检查',
      importance: 5,
      nowMs,
    });
    const stale = await manager1.retain({
      botId,
      tier: 'episodic',
      category: 'observation',
      content: '旧流程允许跳过迁移兼容性检查',
      importance: 4,
      nowMs: nowMs + 1_000,
    });
    await manager1.invalidate({
      botId,
      targetRecordId: stale.record.recordId,
      nowMs: nowMs + 2_000,
    });
    manager1.close();

    const indexDbPath = getBotWorkspaceIndexDbPath(workspaceDir);
    rewriteIndexDbToLegacyV4Schema(indexDbPath);

    // Direct low-level reads on the v4 index must not fail with `no such column: slot_key`.
    const directIndex = createWorkspaceMarkdownIndex();
    try {
      assert.equal(await directIndex.needsRebuild(workspaceDir), true);
      assert.ok((await directIndex.getAppliedOffset(workspaceDir)) > 0);
      assert.equal(await directIndex.needsRebuild(workspaceDir), true);
    } finally {
      directIndex.close();
    }

    const manager2 = createBotMemoryManager({ resolveProjectPath });
    try {
      // Pre-rebuild warm-context expiry check must return empty cleanly without mutating or crashing.
      const expiredBeforeRebuild = await manager2.getExpiredRecordIds!(
        botId,
        [kept.record.recordId],
        nowMs + 5_000,
      );
      assert.deepEqual(Array.from(expiredBeforeRebuild), []);

      // Recall must transparently rebuild v4 -> v5 from ledger without resurrecting invalidated records.
      const hits = await manager2.recall({
        botId,
        query: '数据库迁移兼容性',
        ledgerOnly: true,
        nowMs: nowMs + 5_000,
      });
      assert.deepEqual(
        hits.map((hit) => hit.recordId),
        [kept.record.recordId],
      );

      // Post-upgrade v5 slotKey write and subsequent syncFromCursor must work without redundant rebuild.
      await manager2.retain({
        botId,
        tier: 'semantic',
        category: 'preference',
        content: '默认使用简体中文回复',
        slotKey: 'pref:language',
        importance: 4,
        nowMs: nowMs + 6_000,
      });
      const syncResult = await manager2.syncFromCursor(botId);
      assert.equal(syncResult.rebuilt, false);
    } finally {
      manager2.close();
    }

    const verifiedDb = new Database(indexDbPath, { readonly: true });
    const meta = verifiedDb.prepare("SELECT value FROM index_meta WHERE key = 'schema_version'").get() as { value: string };
    verifiedDb.close();
    assert.equal(meta.value, '5');
  });

  // Scenario B: syncWorkspaceIndex invoked first on a real v4 index DB must rebuild ledger records too.
  await withTempWorkspaceDir(async (workspaceDir) => {
    const botId = 'bot-v4-sync-workspace-first';
    const nowMs = Date.UTC(2027, 0, 1, 10, 0, 0);
    const resolveProjectPath = (id: string) => (id === botId ? workspaceDir : null);
    const manager1 = createBotMemoryManager({ resolveProjectPath });

    const retained = await manager1.retain({
      botId,
      tier: 'semantic',
      category: 'decision',
      content: '索引重建时必须同时恢复账本记忆',
      importance: 5,
      nowMs,
    });
    manager1.close();

    const indexDbPath = getBotWorkspaceIndexDbPath(workspaceDir);
    rewriteIndexDbToLegacyV4Schema(indexDbPath);

    const manager2 = createBotMemoryManager({ resolveProjectPath });
    try {
      await manager2.syncWorkspaceIndex(botId);

      // Immediately after syncWorkspaceIndex, ledger recall must already see the retained record.
      const hits = await manager2.recall({
        botId,
        query: '同时恢复账本记忆',
        ledgerOnly: true,
        nowMs: nowMs + 5_000,
      });
      assert.deepEqual(
        hits.map((hit) => hit.recordId),
        [retained.record.recordId],
      );
    } finally {
      manager2.close();
    }

    // Corrupt index.db file must also be detected by needsRebuild and recovered cleanly.
    fs.writeFileSync(indexDbPath, 'not-a-valid-sqlite-database', 'utf8');
    const manager3 = createBotMemoryManager({ resolveProjectPath });
    try {
      const hits = await manager3.recall({
        botId,
        query: '同时恢复账本记忆',
        ledgerOnly: true,
        nowMs: nowMs + 10_000,
      });
      assert.deepEqual(
        hits.map((hit) => hit.recordId),
        [retained.record.recordId],
      );
    } finally {
      manager3.close();
    }
  });
});

test('corrupted complete ledger lines fail-stop with BOT_LEDGER_CORRUPTED without advancing cursor or resurrecting invalidated records', async () => {
  await withTempWorkspaceDir(async (workspaceDir) => {
    const botId = 'bot-corrupt-line';
    const ledgerPath = getBotLedgerPath(workspaceDir);
    const indexDbPath = getBotWorkspaceIndexDbPath(workspaceDir);
    const manager = createBotMemoryManager({
      resolveProjectPath: (id) => (id === botId ? workspaceDir : null),
    });

    try {
      const retained = await manager.retain({
        botId,
        tier: 'semantic',
        category: 'decision',
        content: '被失效后绝不可因账本损坏而复活的规则',
      });
      await manager.invalidate({
        botId,
        targetRecordId: retained.record.recordId,
      });

      const dbBefore = new Database(indexDbPath, { readonly: true });
      const offsetBefore = (
        dbBefore.prepare("SELECT value FROM index_meta WHERE key = 'ledger_applied_byte_offset'").get() as { value: string }
      ).value;
      dbBefore.close();

      // 1) Appending a complete newline-terminated malformed JSON line must fail-stop on sync/recall.
      await appendFile(ledgerPath, '{not-valid-json\n', 'utf8');
      await assert.rejects(
        () => manager.recall({ botId, query: '复活' }),
        (error: unknown) => error instanceof AppError && error.code === 'BOT_LEDGER_CORRUPTED' && error.statusCode === 500,
      );

      // Cursor must NOT advance past the corrupted line.
      const dbAfter = new Database(indexDbPath, { readonly: true });
      const offsetAfter = (
        dbAfter.prepare("SELECT value FROM index_meta WHERE key = 'ledger_applied_byte_offset'").get() as { value: string }
      ).value;
      dbAfter.close();
      assert.equal(offsetAfter, offsetBefore);

      // 2) Corrupting the invalidate line in the middle of the ledger must fail-stop rebuildFromLedger
      //    instead of silently skipping it and resurrecting the invalidated record.
      const originalLines = (await readFile(ledgerPath, 'utf8')).trim().split('\n');
      await writeFile(ledgerPath, `${originalLines[0]}\n{"opId":"broken-shape"}\n`, 'utf8');
      await assert.rejects(
        () => manager.rebuildFromLedger(botId),
        (error: unknown) => error instanceof AppError && error.code === 'BOT_LEDGER_CORRUPTED' && error.statusCode === 500,
      );
    } finally {
      manager.close();
    }
  });
});

test('workspace-scoped .bot/ledger.jsonl is inherited cleanly when a workspace Bot is recreated with a new botId', async () => {
  await withTempWorkspaceDir(async (workspaceDir) => {
    let activeBotId = 'bot-old-id';
    const manager = createBotMemoryManager({
      resolveBotMeta: (id) => (id === activeBotId ? { projectPath: workspaceDir, name: '继承测试 Bot' } : null),
    });

    try {
      const legacyFact = await manager.retain({
        botId: 'bot-old-id',
        tier: 'semantic',
        category: 'decision',
        content: '工作区跨代继承规则：删旧 Bot 保留 .bot/ 后新建 Bot 必须无报错接管全部记忆',
        importance: 5,
      });
      const legacyObs = await manager.retain({
        botId: 'bot-old-id',
        tier: 'episodic',
        category: 'observation',
        content: '旧 Bot 阶段排查记录：WAL 日志切分正常',
        importance: 3,
      });
      manager.close('bot-old-id', workspaceDir);

      // Simulate deleting the old Bot while keeping `.bot/`, then recreating a new Bot with a new botId.
      activeBotId = 'bot-new-id';

      // Delete `.bot/index.db` as well to force full replay of old-botId ledger lines under the new botId.
      const indexDbPath = getBotWorkspaceIndexDbPath(workspaceDir);
      await rm(indexDbPath, { force: true });
      await rm(`${indexDbPath}-wal`, { force: true });
      await rm(`${indexDbPath}-shm`, { force: true });

      const inheritedList = await manager.listRecords('bot-new-id');
      assert.equal(inheritedList.total, 2);

      const inheritedHits = await manager.recall({
        botId: 'bot-new-id',
        query: '跨代继承规则',
      });
      assert.equal(inheritedHits.length, 1);
      assert.equal(inheritedHits[0]?.recordId, legacyFact.record.recordId);

      // New Bot can invalidate an inherited record and append fresh records cleanly.
      await manager.invalidate({
        botId: 'bot-new-id',
        targetRecordId: legacyObs.record.recordId,
      });
      const freshFact = await manager.retain({
        botId: 'bot-new-id',
        tier: 'semantic',
        category: 'preference',
        content: '新 Bot 追加的偏好：所有命令输出保持精炼',
      });

      const rebuilt = await manager.rebuildFromLedger('bot-new-id');
      assert.equal(rebuilt.indexedCount, 2);

      const finalActive = await manager.listRecords('bot-new-id');
      assert.deepEqual(
        finalActive.records.map((item) => item.recordId).sort(),
        [legacyFact.record.recordId, freshFact.record.recordId].sort(),
      );
    } finally {
      manager.close();
    }
  });
});

test('memory mutations fail fast with BOT_WORKSPACE_UNAVAILABLE when the workspace directory is missing', async () => {
  await withTempWorkspaceDir(async (rootDir) => {
    const missingDir = path.join(rootDir, 'does-not-exist');
    const manager = createBotMemoryManager({
      resolveProjectPath: (id) => (id === 'bot-missing-ws' ? missingDir : null),
    });

    try {
      await assert.rejects(
        () => manager.retain({
          botId: 'bot-missing-ws',
          tier: 'semantic',
          category: 'decision',
          content: '缺失目录时不应静默落盘',
        }),
        (error: unknown) => error instanceof AppError && error.code === 'BOT_WORKSPACE_UNAVAILABLE',
      );
      await assert.rejects(
        () => manager.invalidate({
          botId: 'bot-missing-ws',
          targetRecordId: 'rec-1',
        }),
        (error: unknown) => error instanceof AppError && error.code === 'BOT_WORKSPACE_UNAVAILABLE',
      );
      await assert.rejects(
        () => manager.rebuildFromLedger('bot-missing-ws'),
        (error: unknown) => error instanceof AppError && error.code === 'BOT_WORKSPACE_UNAVAILABLE',
      );
      assert.equal(existsSync(missingDir), false);
      assert.deepEqual(await manager.recall({ botId: 'bot-missing-ws', query: '任何' }), []);
      assert.deepEqual(await manager.listRecords('bot-missing-ws'), { records: [], total: 0 });
    } finally {
      manager.close();
    }
  });
});

test('P2-3: deleting .bot/index.db triggers a single atomic rebuild populating both memory_records and md_chunks, and leaves no half-built DB on mid-rebuild failure', async () => {
  await withTempWorkspaceDir(async (workspaceDir) => {
    const botId = 'bot-atomic-rebuild';
    const resolveProjectPath = (id: string) => (id === botId ? workspaceDir : null);
    const indexDbPath = getBotWorkspaceIndexDbPath(workspaceDir);

    const knowledgeDir = getBotKnowledgeDirPath(workspaceDir);
    await mkdir(knowledgeDir, { recursive: true });
    await writeFile(
      path.join(knowledgeDir, 'architecture.md'),
      '# 架构备忘\n\n## 单存储约束\n工作区 `.bot/index.db` 删除后必须一次性原子重建。\n',
      'utf8',
    );

    const manager1 = createBotMemoryManager({ resolveProjectPath });
    try {
      await manager1.retain({
        botId,
        tier: 'semantic',
        category: 'decision',
        content: '删除索引后首次同步必须同时重建账本与 Markdown 切片',
        importance: 5,
      });
    } finally {
      manager1.close();
    }

    // Delete `.bot/index.db` completely.
    await rm(indexDbPath, { force: true });
    await rm(`${indexDbPath}-wal`, { force: true });
    await rm(`${indexDbPath}-shm`, { force: true });
    assert.equal(existsSync(indexDbPath), false);

    // A single syncFromCursor MUST report `rebuilt: true` and populate BOTH tables atomically.
    const manager2 = createBotMemoryManager({ resolveProjectPath });
    try {
      const syncResult = await manager2.syncFromCursor(botId);
      assert.equal(syncResult.rebuilt, true);
      assert.equal(syncResult.appliedCount, 1);
      assert.equal(existsSync(indexDbPath), true);

      const inspectDb = new Database(indexDbPath, { readonly: true });
      try {
        const ledgerCount = (inspectDb.prepare('SELECT COUNT(*) AS c FROM memory_records').get() as { c: number }).c;
        const mdCount = (inspectDb.prepare('SELECT COUNT(*) AS c FROM md_chunks').get() as { c: number }).c;
        assert.equal(ledgerCount, 1);
        assert.ok(mdCount >= 2, `expected both MEMORY.md and knowledge chunks to be indexed, got ${mdCount}`);
      } finally {
        inspectDb.close();
      }
    } finally {
      manager2.close();
    }

    // Mid-rebuild failure when `.bot/index.db` is missing must NOT leave a half-populated DB behind.
    await rm(indexDbPath, { force: true });
    await rm(`${indexDbPath}-wal`, { force: true });
    await rm(`${indexDbPath}-shm`, { force: true });
    const realIndex = createWorkspaceMarkdownIndex({ embeddingProvider: null });
    const failingIndex: BotWorkspaceMarkdownIndex = {
      ...realIndex,
      async rebuildWorkspace() {
        throw new Error('EIO: simulated failure mid-rebuild');
      },
    };
    const failingManager = createBotMemoryManager({
      workspaceIndex: failingIndex,
      resolveProjectPath,
    });
    try {
      await assert.rejects(
        () => failingManager.syncFromCursor(botId),
        (error: unknown) => error instanceof AppError && error.code === 'BOT_MEMORY_WORKSPACE_SYNC_FAILED',
      );
      assert.equal(existsSync(indexDbPath), false, 'failed atomic rebuild must not leave a partial index.db');
      assert.equal(existsSync(getBotMemoryFilePath(workspaceDir)), true);
    } finally {
      failingManager.close();
    }
  });
});

test('isExistingDirectory and memory reads propagate real permission/I/O errors instead of silently returning empty memory', async (t) => {
  await withTempWorkspaceDir(async (workspaceDir) => {
    const missingDir = path.join(workspaceDir, 'absent');
    const regularFile = path.join(workspaceDir, 'plain.txt');
    await writeFile(regularFile, 'not a dir', 'utf8');

    assert.equal(isExistingDirectory(workspaceDir), true);
    assert.equal(isExistingDirectory(missingDir), false);
    assert.equal(isExistingDirectory(regularFile), false);
    assert.equal(isExistingDirectory(path.join(regularFile, 'child')), false);

    const botId = 'bot-io-error';
    const manager = createBotMemoryManager({
      resolveProjectPath: (id) => (id === botId ? workspaceDir : null),
    });

    const originalStatSync = fs.statSync;
    t.mock.method(fs, 'statSync', ((target: fs.PathLike, opts?: fs.StatSyncOptions) => {
      if (String(target) === workspaceDir) {
        const err = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
        err.code = 'EACCES';
        throw err;
      }
      return originalStatSync(target, opts as never);
    }) as typeof fs.statSync);

    try {
      assert.throws(() => isExistingDirectory(workspaceDir), /EACCES/);
      await assert.rejects(() => manager.recall({ botId, query: '规则' }), /EACCES/);
      await assert.rejects(() => manager.listRecords(botId), /EACCES/);
    } finally {
      manager.close();
    }
  });
});

test('P1 bidirectional MEMORY.md reconciliation: imports hand-written bullets, supersedes edited anchored lines, invalidates deleted lines, ignores fenced code blocks, and preserves rebuildFromLedger recovery', async () => {
  await withTempWorkspaceDir(async (workspaceDir) => {
    const botId = 'bot-md-bidirectional';
    const memoryFile = getBotMemoryFilePath(workspaceDir);
    const manager = createBotMemoryManager({
      resolveBotMeta: (id) => (id === botId ? { projectPath: workspaceDir, name: '双向同步 Bot', status: 'active' } : null),
    });

    try {
      // 1. Hand-write .bot/MEMORY.md before any ledger retain (including custom notes and a fenced code block bullet).
      await mkdir(path.dirname(memoryFile), { recursive: true });
      await writeFile(
        memoryFile,
        [
          '# Memory — 双向同步 Bot',
          '',
          '> 用户手写的顶部说明，对账后必须原样保留。',
          '',
          '```markdown',
          '- 代码块里的示例列表项绝不能被当成真实记忆入账',
          '```',
          '',
          '## 用户偏好与习惯',
          '- 手写偏好：前端组件导入统一走 @/ 别名',
          '',
          '## 关键决策与原则',
          '* 手写决策：数据库 schema 改动必须同步写增量迁移',
          '',
        ].join('\n'),
        'utf8',
      );

      const initialList = await manager.listRecords(botId);
      assert.equal(initialList.total, 2, 'both hand-written bullets outside code fences must import into ledger');
      const prefRecord = initialList.records.find((r) => r.content.includes('@/ 别名'));
      const decRecord = initialList.records.find((r) => r.content.includes('增量迁移'));
      assert.ok(prefRecord);
      assert.ok(decRecord);
      assert.equal(prefRecord.category, 'preference');
      assert.equal(decRecord.category, 'decision');

      // Anchors were backfilled in-place while preserving custom quote, `*` marker, and fenced code block untouched.
      const anchoredMd = await readFile(memoryFile, 'utf8');
      assert.match(anchoredMd, /> 用户手写的顶部说明，对账后必须原样保留。/);
      assert.match(anchoredMd, /- 代码块里的示例列表项绝不能被当成真实记忆入账\n```/);
      assert.match(anchoredMd, new RegExp(`- 手写偏好：前端组件导入统一走 @/ 别名 <!-- mem:${prefRecord.recordId} -->`));
      assert.match(anchoredMd, new RegExp(`\\* 手写决策：数据库 schema 改动必须同步写增量迁移 <!-- mem:${decRecord.recordId} -->`));

      // 2. Edit prefRecord's text in-place (keeping its anchor), duplicate decRecord's line with new text,
      //    and later delete a record -> verify supersede + copy-paste split + delete invalidation.
      const editedAndDuplicatedMd = anchoredMd
        .replace(
          `- 手写偏好：前端组件导入统一走 @/ 别名 <!-- mem:${prefRecord.recordId} -->`,
          `- 手写偏好：前端组件导入统一走 @/ 别名且禁用 interface <!-- mem:${prefRecord.recordId} -->`,
        )
        .replace(
          `* 手写决策：数据库 schema 改动必须同步写增量迁移 <!-- mem:${decRecord.recordId} -->`,
          [
            `* 手写决策：数据库 schema 改动必须同步写增量迁移 <!-- mem:${decRecord.recordId} -->`,
            `* 手写决策：所有路由保持薄层只做参数校验 <!-- mem:${decRecord.recordId} -->`,
          ].join('\n'),
        );
      await writeFile(memoryFile, editedAndDuplicatedMd, 'utf8');

      const afterEditList = await manager.listRecords(botId);
      assert.equal(afterEditList.total, 3);
      assert.equal(afterEditList.records.some((r) => r.recordId === prefRecord.recordId), false, 'edited old recordId must be superseded');
      assert.equal(afterEditList.records.some((r) => r.recordId === decRecord.recordId), true, 'original duplicated line keeps its recordId');
      const updatedPref = afterEditList.records.find((r) => r.content.includes('禁用 interface'));
      const splitDecision = afterEditList.records.find((r) => r.content.includes('路由保持薄层'));
      assert.ok(updatedPref);
      assert.equal(updatedPref.supersedesRecordId, prefRecord.recordId);
      assert.ok(splitDecision);
      assert.notEqual(splitDecision.recordId, decRecord.recordId);

      // 3. Delete `decRecord` line from MEMORY.md -> ledger automatically marks it invalidated.
      const mdAfterEdit = await readFile(memoryFile, 'utf8');
      const mdWithDeletedLine = mdAfterEdit
        .split('\n')
        .filter((line) => !line.includes('增量迁移'))
        .join('\n');
      await writeFile(memoryFile, mdWithDeletedLine, 'utf8');

      const afterDeleteList = await manager.listRecords(botId);
      assert.equal(afterDeleteList.total, 2);
      assert.equal(afterDeleteList.records.some((r) => r.recordId === decRecord.recordId), false);
      const recalledDeleted = await manager.recall({ botId, query: '增量迁移' });
      assert.equal(recalledDeleted.length, 0);

      // 4. Explicit `rebuildFromLedger` after wiping MEMORY.md still restores active ledger facts from `.bot/ledger.jsonl`.
      await writeFile(memoryFile, '# Memory — 双向同步 Bot\n', 'utf8');
      const rebuilt = await manager.rebuildFromLedger(botId);
      assert.equal(rebuilt.indexedCount, 2);
      const restoredMd = await readFile(memoryFile, 'utf8');
      assert.match(restoredMd, /禁用 interface/);
      assert.match(restoredMd, /路由保持薄层/);
      assert.doesNotMatch(restoredMd, /增量迁移/);
    } finally {
      manager.close();
    }
  });
});

test('Review hardening (P1-1, P1-2, P2-3): unmirrored ledger commits survive subsequent MEMORY.md edits, local CAS completes before external mirror, duplicate/sub-bullet/H3/H1 parsing stays accurate, and index.db deletion respects offline MEMORY.md deletes', async () => {
  await withTempWorkspaceDir(async (workspaceDir) => {
    const botId = 'bot-review-hardening';
    const memoryFile = getBotMemoryFilePath(workspaceDir);
    const indexDbPath = getBotWorkspaceIndexDbPath(workspaceDir);

    let externalMirrorSawAnchoredDiskFile = false;
    let triggerConcurrentEditDuringExternal = false;
    const manager = createBotMemoryManager({
      resolveBotMeta: (id) => (id === botId ? { projectPath: workspaceDir, name: '评审加固 Bot', status: 'active' } : null),
      externalProviders: [{
        id: 'slow-external',
        async recall() {
          return [];
        },
        async retain() {
          const onDisk = await readFile(memoryFile, 'utf8').catch(() => '');
          if (onDisk.includes('<!-- mem:')) {
            externalMirrorSawAnchoredDiskFile = true;
          }
          if (triggerConcurrentEditDuringExternal) {
            triggerConcurrentEditDuringExternal = false;
            await writeFile(
              memoryFile,
              `${onDisk.trimEnd()}\n- 外部镜像期间并发手写的新规则\n`,
              'utf8',
            );
          }
        },
      }],
    });

    try {
      // 1. P1-1: R1 succeeds and establishes baseline; R2 commits to ledger/index.db but fails before
      //    writing MEMORY.md. Editing MEMORY.md to add R3 must NOT invalidate R2, and must heal R2 into MEMORY.md!
      const r1 = await manager.retain({
        botId,
        tier: 'semantic',
        category: 'preference',
        content: 'R1_MIRRORED: 已落盘的首条核心偏好',
      });
      const savedR1Md = await readFile(memoryFile, 'utf8');

      // Block MEMORY.md write with a directory so R2 lands in ledger.jsonl + index.db but fails MEMORY.md mirror.
      await rm(memoryFile, { force: true });
      await mkdir(memoryFile, { recursive: true });
      await assert.rejects(
        () => manager.retain({
          botId,
          opId: 'op-r2-unmirrored',
          tier: 'semantic',
          category: 'decision',
          content: 'R2_UNMIRRORED: 账本已提交但尚未写入 MEMORY.md 的决策',
        }),
        (err: unknown) => err instanceof AppError && err.code === 'BOT_MEMORY_WORKSPACE_SYNC_FAILED',
      );

      // Restore MEMORY.md with R1 AND a brand-new hand-written R3 (changing SHA-256).
      await rm(memoryFile, { recursive: true, force: true });
      triggerConcurrentEditDuringExternal = true;
      await writeFile(
        memoryFile,
        `${savedR1Md.trimEnd()}\n- R3_HANDWRITTEN: 用户随后手写的新决策\n`,
        'utf8',
      );

      const firstPass = await manager.listRecords(botId);
      // P1-2 verification: local anchor rewrite completed BEFORE external provider ran, AND the concurrent
      // edit made during external mirror is picked up cleanly on the next read instead of being lost!
      assert.equal(externalMirrorSawAnchoredDiskFile, true, 'local MEMORY.md CAS must finish before external HTTP mirror');
      const afterConcurrentPass = await manager.listRecords(botId);
      const contentsAfterP1 = afterConcurrentPass.records.map((r) => r.content);
      assert.ok(contentsAfterP1.some((c) => c.includes('R1_MIRRORED')));
      assert.ok(contentsAfterP1.some((c) => c.includes('R2_UNMIRRORED')), 'unmirrored active record R2 must NOT be invalidated');
      assert.ok(contentsAfterP1.some((c) => c.includes('R3_HANDWRITTEN')));
      assert.ok(contentsAfterP1.some((c) => c.includes('外部镜像期间并发手写的新规则')), 'concurrent edit during external mirror must not be lost');
      assert.equal(firstPass.records.some((r) => r.recordId === r1.record.recordId), true);
      assert.match(await readFile(memoryFile, 'utf8'), /R2_UNMIRRORED/);

      // 2. P2-3 (a & b): Duplicate untagged lines deduplicate to 1 record; H3 `编码原则` under Preferences
      //    stays `preference`; H1 resets to `decision`; indented sub-bullets stay attached without standalone records.
      await writeFile(
        memoryFile,
        [
          '# Memory — 评审加固 Bot',
          '',
          '## Preferences & Principles',
          '### 编码原则',
          '- DUP_PREF: 严格使用 4 空格缩进',
          '  - 嵌套子说明：缩进列表不应拆成独立无上下文账本项',
          '- DUP_PREF: 严格使用 4 空格缩进',
          '',
          '# 附录章节',
          '- H1_RESET_DECISION: 新一级标题重置为默认决策分类',
          '',
        ].join('\n'),
        'utf8',
      );

      const structuredPass = await manager.listRecords(botId);
      assert.equal(structuredPass.total, 2, 'duplicate untagged lines and nested sub-bullets must yield exactly 2 records');
      const dupPrefRec = structuredPass.records.find((r) => r.content.includes('DUP_PREF'));
      const h1ResetRec = structuredPass.records.find((r) => r.content.includes('H1_RESET_DECISION'));
      assert.equal(dupPrefRec?.category, 'preference');
      assert.equal(h1ResetRec?.category, 'decision');

      // 3. P2-3 (c): Deleting `.bot/index.db` AND deleting `H1_RESET_DECISION` from MEMORY.md while offline
      //    must invalidate `H1_RESET_DECISION` on next read instead of resurrecting it into MEMORY.md!
      manager.close(botId, workspaceDir);
      await rm(indexDbPath, { force: true });
      await rm(`${indexDbPath}-wal`, { force: true });
      await rm(`${indexDbPath}-shm`, { force: true });
      const mdWithoutH1Reset = (await readFile(memoryFile, 'utf8'))
        .split('\n')
        .filter((line) => !line.includes('H1_RESET_DECISION'))
        .join('\n');
      await writeFile(memoryFile, mdWithoutH1Reset, 'utf8');

      const afterOfflineDelete = await manager.listRecords(botId);
      assert.equal(afterOfflineDelete.total, 1);
      assert.equal(afterOfflineDelete.records[0]?.recordId, dupPrefRec?.recordId);
      assert.doesNotMatch(await readFile(memoryFile, 'utf8'), /H1_RESET_DECISION/);
    } finally {
      manager.close();
    }
  });
});

test('P2 MEMORY.md auto-compaction: archives overflow >28 bullets to .bot/knowledge/memory-archive.md down to <=20, protects importance=5 & formatting, coordinates with P1 reconciliation/invalidate/supersede/rebuild, and avoids zombie re-imports', async () => {
  await withTempWorkspaceDir(async (workspaceDir) => {
    const botId = 'bot-p2-compaction';
    const memoryFile = getBotMemoryFilePath(workspaceDir);
    const archiveFile = path.join(getBotKnowledgeDirPath(workspaceDir), 'memory-archive.md');
    const baseNowMs = Date.UTC(2026, 11, 23, 12, 0, 0);
    const threeDaysAgoMs = baseNowMs - 3 * 24 * 60 * 60 * 1000;

    const manager = createBotMemoryManager({
      resolveBotMeta: (id) => (id === botId ? { projectPath: workspaceDir, name: '自动瘦身 Bot', status: 'active' } : null),
    });

    try {
      // Seed custom user quote and code block in .bot/MEMORY.md before retaining 29 entries.
      await mkdir(path.dirname(memoryFile), { recursive: true });
      await writeFile(
        memoryFile,
        [
          '# Memory — 自动瘦身 Bot',
          '',
          '> 用户手写的架构前言，自动归档瘦身时必须原样保留。',
          '',
          '```markdown',
          '- 代码块中的演示项绝不能被归档搬走',
          '```',
          '',
          '## 用户偏好与习惯',
          '',
          '## 关键决策与原则',
          '',
        ].join('\n'),
        'utf8',
      );

      // Retain 5 critical importance=5 rules (4 days old, must stay protected in MEMORY.md).
      const criticalRecords = [];
      for (let i = 1; i <= 5; i += 1) {
        const res = await manager.retain({
          botId,
          tier: 'semantic',
          category: 'decision',
          content: `CRITICAL_IMP5_RULE_${i}: 生产数据库变更必须带回滚脚本 #${i}`,
          importance: 5,
          nowMs: threeDaysAgoMs - i * 60_000,
        });
        criticalRecords.push(res.record);
      }

      // Retain 20 older importance=3 decisions (3 days old, prime candidates for cold archiving).
      const coldRecords = [];
      for (let i = 1; i <= 20; i += 1) {
        const res = await manager.retain({
          botId,
          tier: 'semantic',
          category: 'decision',
          content: `COLD_OLD_DECISION_${String(i).padStart(2, '0')}: 历史模块迁移归档记录条目 ${i}`,
          importance: 3,
          nowMs: threeDaysAgoMs + i * 1_000,
        });
        coldRecords.push(res.record);
      }

      // Up to 25 items (<= 28 high watermark): archive file must NOT exist yet.
      assert.equal(existsSync(archiveFile), false, 'hysteresis must not archive while <= 28 items');

      // Retain 4 fresh preferences (total = 29 > 28 high watermark) -> triggers hysteresis compaction down to <= 20!
      for (let i = 1; i <= 4; i += 1) {
        await manager.retain({
          botId,
          tier: 'semantic',
          category: 'preference',
          content: `FRESH_PREF_${i}: 最新交互与代码风格偏好 #${i}`,
          importance: 4,
          nowMs: baseNowMs + i * 1_000,
        });
      }

      assert.equal(existsSync(archiveFile), true, 'crossing >28 items must create .bot/knowledge/memory-archive.md');
      const compactedMd = await readFile(memoryFile, 'utf8');
      const archivedMd = await readFile(archiveFile, 'utf8');

      const hotAnchoredBullets = compactedMd
        .split('\n')
        .filter((line) => /^[-*]\s+.*<!--\s*mem:/.test(line.trim()));
      assert.ok(
        hotAnchoredBullets.length <= 20,
        `expected MEMORY.md compacted to <= 20 bullets, got ${hotAnchoredBullets.length}`,
      );

      // Custom formatting, importance=5 rules, and fresh preferences survived in hot MEMORY.md.
      assert.match(compactedMd, /> 用户手写的架构前言，自动归档瘦身时必须原样保留。/);
      assert.match(compactedMd, /- 代码块中的演示项绝不能被归档搬走/);
      assert.match(compactedMd, /memory-archive\.md/);
      for (let i = 1; i <= 5; i += 1) {
        assert.match(compactedMd, new RegExp(`CRITICAL_IMP5_RULE_${i}`));
      }
      for (let i = 1; i <= 4; i += 1) {
        assert.match(compactedMd, new RegExp(`FRESH_PREF_${i}`));
      }

      // Oldest low-importance decisions moved to memory-archive.md WITH their `<!-- mem:<id> -->` anchors,
      // and all 29 records remain ACTIVE in the ledger!
      const oldestCold = coldRecords[0]!;
      const secondCold = coldRecords[1]!;
      assert.doesNotMatch(compactedMd, new RegExp(`COLD_OLD_DECISION_01`));
      assert.match(archivedMd, new RegExp(`COLD_OLD_DECISION_01.*<!-- mem:${oldestCold.recordId} -->`));
      const listAfterCompact = await manager.listRecords(botId);
      assert.equal(listAfterCompact.total, 29, 'archived records must remain active in the ledger');

      // P1 reconciliation coordination: hand-editing MEMORY.md after compaction must NEITHER
      // invalidate archived records NOR re-append archived records back into MEMORY.md!
      await writeFile(
        memoryFile,
        `${compactedMd.trimEnd()}\n- HAND_ADDED_AFTER_COMPACT: 归档后手写的新规则\n`,
        'utf8',
      );
      const listAfterHandEdit = await manager.listRecords(botId);
      assert.equal(listAfterHandEdit.total, 30, 'hand-edit reconciliation must keep all 29 prior + 1 new active');
      assert.doesNotMatch(await readFile(memoryFile, 'utf8'), /COLD_OLD_DECISION_01/);

      // Recall finds the cold archived record cleanly as a structured single-fact hit (deduping archive chunk).
      const coldHits = await manager.recall({
        botId,
        query: 'COLD_OLD_DECISION_01 历史模块迁移',
        limit: 5,
      });
      assert.ok(coldHits.some((h) => h.recordId === oldestCold.recordId));
      assert.equal(
        coldHits.some((h) => h.recordId.startsWith('md:.bot/knowledge/memory-archive.md#')),
        false,
        'structured ledger hit must suppress duplicate concatenated memory-archive.md chunk',
      );

      // Invalidating or superseding an archived record prunes it from `.bot/knowledge/memory-archive.md` too!
      await manager.invalidate({
        botId,
        targetRecordId: oldestCold.recordId,
      });
      await manager.retain({
        botId,
        tier: 'semantic',
        category: 'decision',
        content: 'REPLACED_COLD_02: 替换已归档旧决策的新规范',
        importance: 4,
        supersedesRecordId: secondCold.recordId,
        nowMs: baseNowMs + 10_000,
      });
      const archiveAfterPrune = await readFile(archiveFile, 'utf8');
      assert.doesNotMatch(archiveAfterPrune, new RegExp(oldestCold.recordId));
      assert.doesNotMatch(archiveAfterPrune, new RegExp(secondCold.recordId));

      // Wiping MEMORY.md and calling `rebuildFromLedger` restores only non-archived active items into MEMORY.md
      // without dumping archived cold items back into MEMORY.md!
      const thirdCold = coldRecords[2]!;
      assert.match(archiveAfterPrune, new RegExp(thirdCold.recordId));
      await writeFile(memoryFile, '# Memory — 自动瘦身 Bot\n', 'utf8');
      const rebuilt = await manager.rebuildFromLedger(botId);
      assert.equal(rebuilt.indexedCount, 29);
      const restoredHotMd = await readFile(memoryFile, 'utf8');
      assert.match(restoredHotMd, /CRITICAL_IMP5_RULE_1/);
      assert.doesNotMatch(restoredHotMd, new RegExp(`COLD_OLD_DECISION_03`));
    } finally {
      manager.close();
    }
  });
});

test('MEMORY.md hash distinguishes missing files from read failures', async () => {
  await withTempWorkspaceDir(async (projectPath) => {
    assert.equal(botWorkspaceStore.readMemoryFileSha256(projectPath), null);
    await mkdir(path.dirname(getBotMemoryFilePath(projectPath)), { recursive: true });
    await mkdir(getBotMemoryFilePath(projectPath));
    assert.throws(() => botWorkspaceStore.readMemoryFileSha256(projectPath), { code: 'EISDIR' });
  });
});

test('pending MEMORY.md edits survive retain and invalidate before the watcher fires', async () => {
  await withTempWorkspaceDir(async (projectPath) => {
    const botId = 'pending-edits';
    const manager = createBotMemoryManager({
      resolveBotMeta: () => ({ projectPath, name: botId, status: 'active' }),
    });
    try {
      const retain = (content: string) => manager.retain({ botId, tier: 'semantic', category: 'decision', content });
      const first = await retain('original decision');
      for (const action of ['retain', 'invalidate']) {
        const manual = `manual decision before ${action}`;
        await appendFile(getBotMemoryFilePath(projectPath), `\n- ${manual}\n`);
        if (action === 'retain') {
          await retain('second decision');
        } else {
          await manager.invalidate({ botId, targetRecordId: first.record.recordId });
        }
        await manager.reconcileWorkspaceMemoryFile(botId);
        const ledger = await readFile(getBotLedgerPath(projectPath), 'utf8');
        assert.equal(ledger.split(manual).length - 1, 1);
      }
    } finally {
      manager.close();
    }
  });
});

test('reconciliation preserves cold records after index sync fails during compaction', async () => {
  await withTempWorkspaceDir(async (projectPath) => {
    const botId = 'archive-recovery';
    const workspaceIndex = createWorkspaceMarkdownIndex();
    const sync = workspaceIndex.syncWorkspace;
    const archive = path.join(getBotKnowledgeDirPath(projectPath), 'memory-archive.md');
    workspaceIndex.syncWorkspace = async (dir) => {
      if (existsSync(archive)) throw new Error('interrupted archive sync');
      return sync(dir);
    };
    const manager = createBotMemoryManager({
      workspaceIndex,
      resolveBotMeta: () => ({ projectPath, name: botId, status: 'active' }),
    });
    try {
      const now = Date.now();
      const retain = (i: number) => manager.retain({
        botId, tier: 'semantic', category: 'decision', content: `archive decision ${i}`,
        importance: 3, nowMs: i < 28 ? now - 3 * 86400000 + i : now,
      });
      for (let i = 0; i < 28; i++) await retain(i);
      await assert.rejects(retain(28), /interrupted archive sync/);
      workspaceIndex.syncWorkspace = sync;
      assert.equal((await manager.reconcileWorkspaceMemoryFile(botId)).invalidatedCount, 0);
      assert.match(await readFile(archive, 'utf8'), /archive decision/);
    } finally {
      manager.close();
    }
  });
});

test('an edit during ledger commit survives invalidation and superseding of its old anchor', async () => {
  await withTempWorkspaceDir(async (projectPath) => {
    const botId = 'concurrent-edit';
    const workspaceIndex = createWorkspaceMarkdownIndex();
    const apply = workspaceIndex.applyCommittedBatch;
    const file = getBotMemoryFilePath(projectPath);
    workspaceIndex.applyCommittedBatch = async (dir, records, offset) => {
      for (const record of records) {
        if (record.op === 'invalidate' || record.supersedesRecordId) {
          const text = await readFile(file, 'utf8');
          await writeFile(file, text.replace('original text', record.op === 'invalidate' ? 'Original Text' : 'manual edit'));
        }
      }
      return apply(dir, records, offset);
    };
    const manager = createBotMemoryManager({
      workspaceIndex,
      resolveBotMeta: () => ({ projectPath, name: botId, status: 'active' }),
    });
    try {
      for (const op of ['invalidate', 'upsert']) {
        const input = { botId, tier: 'semantic', category: 'decision' } as const;
        const { record } = await manager.retain({ ...input, content: op === 'invalidate' ? 'original text' : 'original text two' });
        if (op === 'invalidate') {
          await manager.invalidate({ botId, targetRecordId: record.recordId });
        } else {
          await manager.retain({ ...input, content: 'replacement', supersedesRecordId: record.recordId });
        }
        await manager.reconcileWorkspaceMemoryFile(botId);
        const expected = op === 'invalidate' ? 'Original Text' : 'manual edit';
        assert.ok((await readFile(file, 'utf8')).includes(expected));
        assert.ok((await readFile(getBotLedgerPath(projectPath), 'utf8')).includes(expected));
      }
    } finally {
      manager.close();
    }
  });
});

test('an inaccessible MEMORY.md stops the rebuild before restoring files', async () => {
  await withTempWorkspaceDir(async (projectPath) => {
    const file = getBotMemoryFilePath(projectPath);
    await mkdir(path.dirname(file), { recursive: true });
    fs.symlinkSync(file, file);
    const manager = createBotMemoryManager({ resolveProjectPath: () => projectPath });
    try {
      await assert.rejects(manager.syncFromCursor('unreadable'), { code: 'ELOOP' });
      assert.ok(fs.lstatSync(file).isSymbolicLink());
    } finally {
      manager.close();
    }
  });
});

test('a failed directory scan does not remove indexed Markdown', async () => {
  await withTempWorkspaceDir(async (projectPath) => {
    const index = createWorkspaceMarkdownIndex();
    const dir = getBotKnowledgeDirPath(projectPath);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'test.md'), 'Indexed knowledge');
    try {
      await index.syncWorkspace(projectPath);
      await fs.promises.rename(dir, dir + '-saved');
      await writeFile(dir, 'not a directory');
      await assert.rejects(index.syncWorkspace(projectPath), { code: 'ENOTDIR' });
      await rm(dir);
      await fs.promises.rename(dir + '-saved', dir);
      assert.equal((await index.syncWorkspace(projectPath)).indexedFiles, 0);
    } finally {
      index.close();
    }
  });
});
