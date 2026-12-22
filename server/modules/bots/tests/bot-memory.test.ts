import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { appendFile, mkdtemp, open, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import Database from 'better-sqlite3';

import { closeConnection } from '@/modules/database/index.js';
import type { BotMemoryAdapter } from '@/shared/types.js';
import { AppError } from '@/shared/utils.js';

import { createBotMemoryManager } from '../bot-memory-manager.service.js';
import { resolveBotsRootDir } from '../bot-storage-paths.js';
import { createSqliteFtsMemoryAdapter } from '../sqlite-fts-memory.adapter.js';

async function withTempBotsDir(runTest: (botsDir: string) => void | Promise<void>): Promise<void> {
  const botsDir = await mkdtemp(path.join(tmpdir(), 'cloudcli-bot-memory-'));
  try {
    await runTest(botsDir);
  } finally {
    await rm(botsDir, { recursive: true, force: true });
  }
}

test('SQLite FTS5 recalls Chinese and English memories with strict per-Bot isolation and filters', async () => {
  await withTempBotsDir(async (botsDir) => {
    const manager = createBotMemoryManager({ baseDir: botsDir });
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
  await withTempBotsDir(async (botsDir) => {
    const botId = 'bot-ac5';
    const ledgerPath = path.join(botsDir, botId, 'ledger.jsonl');
    const indexDbPath = path.join(botsDir, botId, 'index-fts', 'memory.db');
    const nowMs = Date.UTC(2026, 11, 20, 14, 0, 0);

    const manager1 = createBotMemoryManager({ baseDir: botsDir });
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

    // Scenario A: Restart with existing memory.db + truncated tail recovery.
    const manager2 = createBotMemoryManager({ baseDir: botsDir });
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

    // Scenario B: Delete memory.db completely (simulating index loss) and restart.
    await rm(indexDbPath, { force: true });
    await rm(`${indexDbPath}-wal`, { force: true });
    await rm(`${indexDbPath}-shm`, { force: true });

    const manager3 = createBotMemoryManager({ baseDir: botsDir });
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
  await withTempBotsDir(async (botsDir) => {
    const botId = 'bot-retry';
    const ledgerPath = path.join(botsDir, botId, 'ledger.jsonl');
    const innerAdapter = createSqliteFtsMemoryAdapter({ baseDir: botsDir });
    let failNextBatch = true;

    const flakyAdapter: BotMemoryAdapter = {
      ...innerAdapter,
      async applyCommittedBatch(id, records, nextByteOffset) {
        if (failNextBatch) {
          failNextBatch = false;
          throw new Error('Simulated SQLite index write failure');
        }
        return innerAdapter.applyCommittedBatch(id, records, nextByteOffset);
      },
    };

    const manager = createBotMemoryManager({ baseDir: botsDir, adapter: flakyAdapter });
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
  await withTempBotsDir(async (botsDir) => {
    const botId = 'bot-short-write';
    const ledgerPath = path.join(botsDir, botId, 'ledger.jsonl');

    // 1) Fault-inject a short write: first write call lands half the buffer, second returns 0 bytesWritten.
    const shortWriteManager = createBotMemoryManager({
      baseDir: botsDir,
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
      baseDir: botsDir,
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

    // 3) If an adapter fails to apply the op without throwing, retain rejects as unverified.
    const baseAdapter = createSqliteFtsMemoryAdapter({ baseDir: botsDir });
    const silentDropAdapter: BotMemoryAdapter = {
      ...baseAdapter,
      async applyCommittedBatch(_id, _records, _nextOffset) {
        return { appliedCount: 0, skippedDuplicateCount: 0 };
      },
    };
    const unverifiedManager = createBotMemoryManager({
      baseDir: botsDir,
      adapter: silentDropAdapter,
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

test('concurrent retain, invalidate, and rebuildFromLedger operations serialize cleanly per Bot', async () => {
  await withTempBotsDir(async (botsDir) => {
    const botId = 'bot-concurrent';
    const manager = createBotMemoryManager({ baseDir: botsDir });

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

test('FTS5 v3 ranks CJK 2/3-gram multi-concept matches, tag weights, and semantic vs episodic decay accurately', async () => {
  await withTempBotsDir(async (botsDir) => {
    const botId = 'bot-fts-v3';
    const manager = createBotMemoryManager({ baseDir: botsDir });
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

test('FTS5 v3 detects legacy schema_version=2 index and automatically rebuilds from ledger without resurrecting invalidated records', async () => {
  await withTempBotsDir(async (botsDir) => {
    const botId = 'bot-schema-upgrade';
    const nowMs = Date.UTC(2026, 11, 21, 12, 0, 0);
    const manager1 = createBotMemoryManager({ baseDir: botsDir });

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

    // Downgrade schema_version to '2' and strip 3-gram tokens to simulate a pre-2b index on disk.
    const indexDbPath = path.join(botsDir, botId, 'index-fts', 'memory.db');
    const rawDb = new Database(indexDbPath);
    rawDb.prepare("UPDATE memory_meta SET value = '2' WHERE key = 'schema_version'").run();
    rawDb.prepare("UPDATE memory_fts SET search_tokens = '数据 据库' WHERE record_id = ?").run(kept.record.recordId);
    rawDb.close();

    const manager2 = createBotMemoryManager({ baseDir: botsDir });
    try {
      const syncResult = await manager2.syncFromCursor(botId);
      assert.equal(syncResult.rebuilt, true, 'legacy schema_version=2 must trigger automatic atomic rebuild');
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
      assert.equal(secondSync.rebuilt, false, 'upgraded v3 index must not rebuild redundantly');
    } finally {
      manager2.close();
    }

    const verifiedDb = new Database(indexDbPath, { readonly: true });
    const meta = verifiedDb.prepare("SELECT value FROM memory_meta WHERE key = 'schema_version'").get() as { value: string };
    verifiedDb.close();
    assert.equal(meta.value, '3');
  });
});

test('corrupted complete ledger lines fail-stop with BOT_LEDGER_CORRUPTED without advancing cursor or resurrecting invalidated records', async () => {
  await withTempBotsDir(async (botsDir) => {
    const botId = 'bot-corrupt-line';
    const ledgerPath = path.join(botsDir, botId, 'ledger.jsonl');
    const indexDbPath = path.join(botsDir, botId, 'index-fts', 'memory.db');
    const manager = createBotMemoryManager({ baseDir: botsDir });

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
        dbBefore.prepare("SELECT value FROM memory_meta WHERE key = 'applied_byte_offset'").get() as { value: string }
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
        dbAfter.prepare("SELECT value FROM memory_meta WHERE key = 'applied_byte_offset'").get() as { value: string }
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

test('resolveBotsRootDir isolates alongside file-backed DATABASE_PATH and uses a self-cleaning sandbox for :memory: DB', async () => {
  const prevBotsDir = process.env.CLOUDCLI_BOTS_DIR;
  const prevDbPath = process.env.DATABASE_PATH;
  const scratchRoot = await mkdtemp(path.join(tmpdir(), 'cloudcli-db-isolation-'));

  try {
    delete process.env.CLOUDCLI_BOTS_DIR;
    process.env.DATABASE_PATH = path.join(scratchRoot, 'auth.db');

    // Co-locates bots next to file-backed DATABASE_PATH.
    assert.equal(resolveBotsRootDir(), path.join(scratchRoot, 'bots'));

    // Explicit CLOUDCLI_BOTS_DIR overrides DATABASE_PATH, and explicit baseDir overrides both.
    const customDir = path.join(scratchRoot, 'custom-bots');
    process.env.CLOUDCLI_BOTS_DIR = customDir;
    assert.equal(resolveBotsRootDir(), customDir);
    assert.equal(resolveBotsRootDir(path.join(scratchRoot, 'explicit-bots')), path.join(scratchRoot, 'explicit-bots'));

    // In-memory DATABASE_PATH allocates an ephemeral sandbox under os.tmpdir() and cleans it on closeConnection().
    delete process.env.CLOUDCLI_BOTS_DIR;
    process.env.DATABASE_PATH = ':memory:';
    const sandbox1 = resolveBotsRootDir();
    assert.ok(sandbox1.startsWith(path.resolve(tmpdir())));
    assert.equal(existsSync(sandbox1), true);
    assert.equal(resolveBotsRootDir(), sandbox1);

    closeConnection();
    assert.equal(existsSync(sandbox1), false);

    const sandbox2 = resolveBotsRootDir();
    assert.notEqual(sandbox2, sandbox1);
    assert.equal(existsSync(sandbox2), true);
    closeConnection();
    assert.equal(existsSync(sandbox2), false);
  } finally {
    if (prevBotsDir === undefined) {
      delete process.env.CLOUDCLI_BOTS_DIR;
    } else {
      process.env.CLOUDCLI_BOTS_DIR = prevBotsDir;
    }
    if (prevDbPath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = prevDbPath;
    }
    await rm(scratchRoot, { recursive: true, force: true });
  }
});
