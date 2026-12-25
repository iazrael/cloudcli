import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb, sessionWorkDb } from '@/modules/database/index.js';
import { startSessionWorkTracking } from '@/modules/providers/services/session-work-tracker.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

async function withSession(run: (sessionId: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'session-interruption-'));
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();

  try {
    const sessionId = 'interrupted-session';
    const transcriptPath = path.join(directory, `${sessionId}.jsonl`);
    const rows = ['question', 'working on it', 'later question', 'later answer'].map((text, index) => ({
      type: index % 2 === 0 ? 'user' : 'assistant',
      uuid: `row-${index}`,
      parentUuid: index === 0 ? null : `row-${index - 1}`,
      sessionId,
      timestamp: `2026-01-01T0${index}:00:00.000Z`,
      message: { role: index % 2 === 0 ? 'user' : 'assistant', content: [{ type: 'text', text }] },
    }));
    await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`);
    sessionsDb.createSession(sessionId, 'claude', '/tmp/project', 'Work', rows[0].timestamp, rows[3].timestamp, transcriptPath);
    await run(sessionId);
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(directory, { recursive: true, force: true });
  }
}

test('history shows where a server restart cut the work off', { concurrency: false }, async () => {
  await withSession(async (sessionId) => {
    sessionWorkDb.setOpenWork([sessionId, 'no-such-session']);
    assert.equal(sessionWorkDb.interruptOpenWork('2026-01-01T01:30:00.000Z'), 1);

    const history = await sessionsService.fetchHistory(sessionId);
    assert.deepEqual(history.messages.map((row) => row.summaryKey ?? row.content), [
      'question', 'working on it', 'taskNotices.serverRestarted', 'later question', 'later answer',
    ]);
    assert.equal(history.total, 5);

    const page = await sessionsService.fetchHistory(sessionId, { limit: 2, offset: 2 });
    assert.deepEqual(page.messages.map((row) => row.kind), ['text', 'task_notification']);
    assert.equal(page.hasMore, true);
  });
});

test('work that ended before the server stopped is not interrupted', { concurrency: false }, async () => {
  await withSession(async (sessionId) => {
    sessionWorkDb.setOpenWork([sessionId]);
    sessionWorkDb.setOpenWork([]);
    assert.equal(sessionWorkDb.interruptOpenWork('2026-01-01T01:30:00.000Z'), 0);
    assert.deepEqual(sessionWorkDb.listInterruptions(sessionId), []);
  });
});

test('a run in progress at shutdown is reported by the next start', { concurrency: false }, async () => {
  await withSession(async (sessionId) => {
    const server = startSessionWorkTracking();
    chatRunRegistry.startRun({
      appSessionId: sessionId,
      provider: 'claude',
      providerSessionId: sessionId,
      connection: { readyState: 1, send: () => undefined },
      userId: null,
    });
    server.stop();
    chatRunRegistry.clearAll();
    assert.deepEqual(sessionWorkDb.listInterruptions(sessionId), []);

    startSessionWorkTracking().stop();
    assert.equal(sessionWorkDb.listInterruptions(sessionId).length, 1);
    startSessionWorkTracking().stop();
    assert.equal(sessionWorkDb.listInterruptions(sessionId).length, 1);
  });
});
