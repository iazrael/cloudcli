import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, it } from 'node:test';

import { listMemoryCandidates, observeMemoryCandidate } from '../bot-memory-candidates.store.js';
import { normalizeBotMemorySlotKey, parseBotMemoryValidUntilMs } from '../bot-memory-gate.js';
import { createBotMemoryManager } from '../bot-memory-manager.service.js';
import { flushMemoryUsageStats, recordMemoryRecallHits } from '../bot-memory-stats.store.js';
import { botWorkspaceStore } from '../bot-workspace.store.js';

const tempDirs: string[] = [];

function createTempWorkspace(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cloudcli-bot-lifecycle-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  flushMemoryUsageStats();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Bot memory lifecycle: recall stats boost, slotKey superseding, validUntilMs expiry, and episode TTL', () => {
  it('normalizes valid slotKeys and rejects invalid formats', () => {
    assert.equal(normalizeBotMemorySlotKey('  Pref:Language  '), 'pref:language');
    assert.equal(normalizeBotMemorySlotKey('env.primary_db-1'), 'env.primary_db-1');
    assert.equal(normalizeBotMemorySlotKey(''), undefined);
    assert.equal(normalizeBotMemorySlotKey(undefined), undefined);
    assert.equal(normalizeBotMemorySlotKey('a'), null);
    assert.equal(normalizeBotMemorySlotKey('bad slot with spaces'), null);
    assert.equal(normalizeBotMemorySlotKey('中文槽位'), null);
  });

  it('parses validUntilMs from ISO dates, datetimes, and epoch numbers', () => {
    assert.equal(parseBotMemoryValidUntilMs('2027-03-31'), Date.UTC(2027, 2, 31, 23, 59, 59, 999));
    assert.equal(parseBotMemoryValidUntilMs('2027-03-31T12:00:00Z'), Date.UTC(2027, 2, 31, 12, 0, 0));
    assert.equal(parseBotMemoryValidUntilMs(1800000000000), 1800000000000);
    assert.equal(parseBotMemoryValidUntilMs(''), undefined);
    assert.equal(parseBotMemoryValidUntilMs('2027-02-30'), null);
    assert.equal(parseBotMemoryValidUntilMs('not-a-date'), null);
    assert.equal(parseBotMemoryValidUntilMs(-100), null);
  });

  it('boosts older frequently recalled ledger records above unhit newer peers during recall', async () => {
    const workspace = createTempWorkspace();
    const botId = 'bot-stats-boost';
    const manager = createBotMemoryManager({
      resolveBotMeta: () => ({ projectPath: workspace, name: 'StatsBot', status: 'active' }),
    });

    try {
      const nowMs = Date.UTC(2027, 0, 1, 12, 0, 0);
      const oldMs = nowMs - 150 * 24 * 60 * 60 * 1000;
      const recentMs = nowMs - 20 * 24 * 60 * 60 * 1000;

      const older = await manager.retain({
        botId,
        opId: 'op-old',
        tier: 'semantic',
        category: 'preference',
        content: 'deploy pipeline alpha uses strict verification',
        importance: 4,
        nowMs: oldMs,
      });
      const newer = await manager.retain({
        botId,
        opId: 'op-new',
        tier: 'semantic',
        category: 'preference',
        content: 'deploy pipeline beta uses strict verification',
        importance: 4,
        nowMs: recentMs,
      });

      // Without recall stats, the newer record scores higher due to recency decay.
      const before = await manager.recall({
        botId,
        query: 'deploy pipeline strict verification',
        ledgerOnly: true,
        limit: 5,
        nowMs,
      });
      assert.equal(before[0]?.recordId, newer.record.recordId);

      // Record multiple recent recall hits on the older record and flush stats to disk.
      for (let i = 0; i < 6; i += 1) {
        recordMemoryRecallHits(workspace, [older.record.recordId], nowMs - 1_000);
      }
      flushMemoryUsageStats(workspace);

      const after = await manager.recall({
        botId,
        query: 'deploy pipeline strict verification',
        ledgerOnly: true,
        limit: 5,
        nowMs,
      });
      assert.equal(after[0]?.recordId, older.record.recordId);
      assert.ok(after[0]!.score > after[1]!.score);
    } finally {
      manager.close();
    }
  });

  it('deterministically supersedes same-slotKey semantic memories, deduplicates identical writes, and survives undo & rebuild', async () => {
    const workspace = createTempWorkspace();
    const botId = 'bot-slot-key';
    const manager = createBotMemoryManager({
      resolveBotMeta: () => ({ projectPath: workspace, name: 'SlotBot', status: 'active' }),
    });

    try {
      const t1 = Date.UTC(2027, 0, 1, 10, 0, 0);
      const t2 = t1 + 10_000;
      const t3 = t2 + 10_000;

      await assert.rejects(
        manager.retain({
          botId,
          tier: 'semantic',
          category: 'preference',
          content: 'Prefer Python',
          slotKey: 'bad slot!',
          nowMs: t1,
        }),
        { code: 'INVALID_BOT_MEMORY_INPUT', statusCode: 400 },
      );

      const first = await manager.retain({
        botId,
        opId: 'op-lang-1',
        tier: 'semantic',
        category: 'preference',
        content: 'Primary backend language is Python.',
        importance: 5,
        slotKey: 'Pref:Language',
        nowMs: t1,
      });
      assert.equal(first.record.slotKey, 'pref:language');
      assert.equal(first.deduplicated, false);

      const noop = await manager.retain({
        botId,
        opId: 'op-lang-noop',
        tier: 'semantic',
        category: 'preference',
        content: 'Primary backend language is Python.',
        importance: 5,
        slotKey: 'pref:language',
        nowMs: t2,
      });
      assert.equal(noop.deduplicated, true);
      assert.equal(noop.record.recordId, first.record.recordId);

      const second = await manager.retain({
        botId,
        opId: 'op-lang-2',
        tier: 'semantic',
        category: 'preference',
        content: 'Primary backend language is TypeScript.',
        importance: 5,
        slotKey: 'pref:language',
        nowMs: t3,
      });
      assert.equal(second.deduplicated, false);
      assert.equal(second.record.supersedesRecordId, first.record.recordId);
      assert.equal(second.record.slotKey, 'pref:language');

      const activeList = await manager.listRecords(botId, { includeInvalidated: false, tiers: ['semantic'] });
      assert.equal(activeList.records.length, 1);
      assert.equal(activeList.records[0]?.recordId, second.record.recordId);
      assert.equal(activeList.records[0]?.slotKey, 'pref:language');

      const undoRes = await manager.undoOp({
        botId,
        targetOpId: 'op-lang-2',
        nowMs: t3 + 5_000,
      });
      assert.equal(undoRes.action, 'reverted_supersede');

      const afterUndo = await manager.listRecords(botId, { includeInvalidated: false, tiers: ['semantic'] });
      assert.equal(afterUndo.records.length, 1);
      assert.equal(afterUndo.records[0]?.content, 'Primary backend language is Python.');
      assert.equal(afterUndo.records[0]?.slotKey, 'pref:language');

      await manager.rebuildFromLedger(botId);
      const third = await manager.retain({
        botId,
        opId: 'op-lang-3',
        tier: 'semantic',
        category: 'preference',
        content: 'Primary backend language is Rust.',
        importance: 5,
        slotKey: 'pref:language',
        nowMs: t3 + 10_000,
      });
      assert.equal(third.record.supersedesRecordId, afterUndo.records[0]?.recordId);
    } finally {
      manager.close();
    }
  });

  it('filters expired validUntilMs records from recall and default listing while retaining them in audit history', async () => {
    const workspace = createTempWorkspace();
    const botId = 'bot-expiry';
    const manager = createBotMemoryManager({
      resolveBotMeta: () => ({ projectPath: workspace, name: 'ExpiryBot', status: 'active' }),
    });

    try {
      const nowMs = Date.now();
      const pastMs = nowMs - 60_000;
      const soonExpiryMs = nowMs + 10_000;

      await assert.rejects(
        manager.retain({
          botId,
          tier: 'semantic',
          category: 'decision',
          content: 'Freeze deploys temporarily.',
          validUntilMs: pastMs,
          nowMs,
        }),
        { code: 'INVALID_BOT_MEMORY_INPUT', statusCode: 400 },
      );

      const tempConstraint = await manager.retain({
        botId,
        opId: 'op-freeze',
        tier: 'semantic',
        category: 'decision',
        content: 'Freeze production deploys until release window closes.',
        importance: 5,
        validUntilMs: soonExpiryMs,
        nowMs,
      });
      assert.equal(tempConstraint.record.validUntilMs, soonExpiryMs);

      const beforeExpiry = await manager.recall({
        botId,
        query: 'Freeze production deploys',
        ledgerOnly: true,
        nowMs: nowMs + 1_000,
      });
      assert.equal(beforeExpiry.some((h) => h.recordId === tempConstraint.record.recordId), true);

      const afterExpiryMs = soonExpiryMs + 1_000;
      const afterExpiry = await manager.recall({
        botId,
        query: 'Freeze production deploys',
        ledgerOnly: true,
        nowMs: afterExpiryMs,
      });
      assert.equal(afterExpiry.some((h) => h.recordId === tempConstraint.record.recordId), false);

      const expiredSet = await manager.getExpiredRecordIds?.(
        botId,
        [tempConstraint.record.recordId],
        afterExpiryMs,
      );
      assert.equal(expiredSet?.has(tempConstraint.record.recordId), true);

      const audit = await manager.listRecords(botId, { includeInvalidated: true, tiers: ['semantic'] });
      assert.equal(audit.records.some((rec) => rec.recordId === tempConstraint.record.recordId), true);

      // Idempotent retry after expiry still returns the original committed record.
      const retryAfterExpiry = await manager.retain({
        botId,
        opId: 'op-freeze',
        tier: 'semantic',
        category: 'decision',
        content: 'Freeze production deploys until release window closes.',
        importance: 5,
        validUntilMs: soonExpiryMs,
        nowMs: afterExpiryMs,
      });
      assert.equal(retryAfterExpiry.deduplicated, true);
      assert.equal(retryAfterExpiry.record.recordId, tempConstraint.record.recordId);

      // Warm context excludes expired recordIds cleanly even though MEMORY.md retains the line until pruned.
      const warmFiltered = botWorkspaceStore.readMemoryForWarmContext(
        workspace,
        1_200,
        new Set([tempConstraint.record.recordId]),
      );
      assert.equal(warmFiltered.mode, 'empty');
      assert.equal(warmFiltered.includedRecordIds.length, 0);
    } finally {
      manager.close();
    }
  });

  it('replaces candidate slotKey value without false auto-promotion and prunes expired validUntilMs candidates', () => {
    const workspace = createTempWorkspace();
    const t1 = Date.UTC(2027, 0, 1, 10, 0, 0);
    const t2 = t1 + 60_000;

    const first = observeMemoryCandidate(
      workspace,
      {
        content: 'Prefer Python with Django and Celery for all backend microservices in this repo.',
        category: 'preference',
        importance: 4,
        sourceType: 'auto_consolidator',
        sourceSessionId: 'sess-1',
        slotKey: 'pref:backend_stack',
        validUntilMs: t1 + 3 * 24 * 60 * 60 * 1000,
      },
      t1,
    );
    assert.equal(first.shouldAutoPromote, false);
    assert.equal(first.candidate.expiresAtMs, t1 + 3 * 24 * 60 * 60 * 1000);

    // Different shorter value for the same slot in a new session must overwrite content and reset rehearsal count.
    const replaced = observeMemoryCandidate(
      workspace,
      {
        content: 'Prefer TypeScript.',
        category: 'preference',
        importance: 4,
        sourceType: 'auto_consolidator',
        sourceSessionId: 'sess-2',
        slotKey: 'pref:backend_stack',
        validUntilMs: t1 + 2 * 24 * 60 * 60 * 1000,
      },
      t2,
    );
    assert.equal(replaced.candidate.content, 'Prefer TypeScript.');
    assert.equal(replaced.candidate.seenCount, 1);
    assert.deepEqual(replaced.candidate.sessionIds, ['sess-2']);
    assert.equal(replaced.shouldAutoPromote, false);

    // After validUntilMs elapses, the candidate is automatically pruned.
    const afterExpiry = listMemoryCandidates(workspace, t1 + 2 * 24 * 60 * 60 * 1000 + 1);
    assert.equal(afterExpiry.length, 0);
  });

  it('prunes expired episode files older than retentionDays while preserving recent ones and skipping symlinks', () => {
    const workspace = createTempWorkspace();
    const episodesDir = path.join(workspace, '.bot', 'episodes');
    fs.mkdirSync(episodesDir, { recursive: true });

    const nowMs = Date.UTC(2027, 0, 1, 12, 0, 0);
    const oldFile = path.join(episodesDir, '2026-11-01.md');
    const borderRecentFile = path.join(episodesDir, '2026-12-20.md');
    const outsideTarget = path.join(workspace, 'outside.md');
    const symlinkFile = path.join(episodesDir, '2026-10-01.md');

    fs.writeFileSync(oldFile, '# 2026-11-01\n- old handoff\n', 'utf8');
    fs.writeFileSync(borderRecentFile, '# 2026-12-20\n- recent handoff\n', 'utf8');
    fs.writeFileSync(outsideTarget, 'do not delete', 'utf8');
    fs.symlinkSync(outsideTarget, symlinkFile);

    const result = botWorkspaceStore.pruneExpiredEpisodeFiles(workspace, 30, nowMs);
    assert.deepEqual(result.deletedDateKeys, ['2026-11-01']);
    assert.equal(fs.existsSync(oldFile), false);
    assert.equal(fs.existsSync(borderRecentFile), true);
    assert.equal(fs.existsSync(outsideTarget), true);
  });
});
