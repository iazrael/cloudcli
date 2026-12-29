import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { sessionSynchronizerService } from '@/modules/providers/services/session-synchronizer.service.js';

async function withIsolatedEnv<T>(
  overrides: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const previous = new Map<string, string | undefined>();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, process.env[key]);
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
}

test('pruneOrphanedSessions removes deleted Antigravity per-session brain trees while sparing live DBs and missing roots', async () => {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'agy-orphan-prune-'));
  const agyDataDir = path.join(tempRoot, 'antigravity-cli');
  const brainRoot = path.join(agyDataDir, 'brain');
  const conversationsRoot = path.join(agyDataDir, 'conversations');
  const projectPath = path.join(tempRoot, 'workspace');

  const orphanId = '065ff109-7757-4482-8ee0-bca0b89e69f3';
  const liveDbOnlyId = '11111111-2222-4333-8444-555555555555';
  const liveTranscriptId = '22222222-3333-4444-8555-666666666666';

  await mkdir(brainRoot, { recursive: true });
  await mkdir(conversationsRoot, { recursive: true });
  await mkdir(projectPath, { recursive: true });

  // 1) liveDbOnlyId has no brain directory, but its conversation DB still exists.
  await writeFile(path.join(conversationsRoot, `${liveDbOnlyId}.db`), '');

  // 2) liveTranscriptId has its brain transcript on disk.
  const liveTranscriptPath = path.join(brainRoot, liveTranscriptId, '.system_generated', 'logs', 'transcript.jsonl');
  await mkdir(path.dirname(liveTranscriptPath), { recursive: true });
  await writeFile(liveTranscriptPath, '{}\n');

  const orphanTranscriptPath = path.join(brainRoot, orphanId, '.system_generated', 'logs', 'transcript.jsonl');
  const liveDbOnlyTranscriptPath = path.join(brainRoot, liveDbOnlyId, '.system_generated', 'logs', 'transcript.jsonl');

  try {
    await withIsolatedEnv(
      {
        DATABASE_PATH: ':memory:',
        CLOUDCLI_ANTIGRAVITY_DATA_DIR: agyDataDir,
        ZCODE_STORAGE_DIR: path.join(tempRoot, 'zcode'),
        CODEX_HOME: path.join(tempRoot, 'codex'),
        CLAUDE_CONFIG_DIR: path.join(tempRoot, 'claude'),
        XDG_DATA_HOME: path.join(tempRoot, 'xdg-data'),
        CLOUDCLI_CURSOR_DATA_DIR: path.join(tempRoot, 'cursor'),
      },
      async () => {
        await initializeDatabase();
        try {
          sessionsDb.createSession(orphanId, 'antigravity', projectPath, 'Untitled Antigravity Session', undefined, undefined, orphanTranscriptPath);
          sessionsDb.createSession(liveDbOnlyId, 'antigravity', projectPath, 'Live DB Session', undefined, undefined, liveDbOnlyTranscriptPath);
          sessionsDb.createSession(liveTranscriptId, 'antigravity', projectPath, 'Live Transcript Session', undefined, undefined, liveTranscriptPath);

          // No file remains, but the old app row must survive a fresh discovery pass.
          sessionsDb.createSession('old-cursor', 'cursor', projectPath, 'Keep this title', undefined, undefined, path.join(tempRoot, 'cursor', 'gone.jsonl'));
          const priorRow = sessionsDb.getSessionById('old-cursor');
          assert.equal(priorRow?.provider, 'cursor');
          const result = await sessionSynchronizerService.synchronizeSessions();
          assert.equal(result.failures.length, 0);
          assert.equal(result.prunedOrphans, 1);
          assert.deepEqual(sessionsDb.getSessionById('old-cursor'), priorRow);
          assert.equal(sessionsDb.getSessionById(orphanId), null, 'deleted Antigravity session should be pruned');
          assert.ok(sessionsDb.getSessionById(liveDbOnlyId), 'session with durable conversation DB must be kept');
          assert.ok(sessionsDb.getSessionById(liveTranscriptId), 'session with transcript file must be kept');

          // When the brain root itself disappears (unmounted volume), do not prune remaining rows.
          await rm(brainRoot, { recursive: true, force: true });
          const unmountedResult = await sessionSynchronizerService.synchronizeSessions();
          assert.equal(unmountedResult.prunedOrphans, 0);
          assert.ok(sessionsDb.getSessionById(liveTranscriptId), 'missing brain root must not wipe indexed sessions');
        } finally {
          closeConnection();
        }
      },
    );
  } finally {
    await rm(tempRoot, { recursive: true, force: true });
  }
});
