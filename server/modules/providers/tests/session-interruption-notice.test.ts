import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb, sessionWorkDb } from '@/modules/database/index.js';
import { providerRegistry } from '@/modules/providers/provider.registry.js';
import { startSessionWorkTracking } from '@/modules/providers/services/session-work-tracker.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { FetchHistoryOptions, NormalizedMessage } from '@/shared/types.js';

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

function startRun(sessionId: string) {
  return chatRunRegistry.startRun({
    appSessionId: sessionId,
    provider: 'claude',
    providerSessionId: sessionId,
    connection: { readyState: 1, send: () => undefined },
    userId: null,
  });
}

test('history shows where a server restart cut the work off', { concurrency: false }, async () => {
  await withSession(async (sessionId) => {
    sessionWorkDb.setOpenWork([sessionId, 'no-such-session'].map((id) => ({ sessionId: id, certain: true })));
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
    sessionWorkDb.setOpenWork([{ sessionId, certain: true }]);
    sessionWorkDb.setOpenWork([]);
    assert.equal(sessionWorkDb.interruptOpenWork('2026-01-01T01:30:00.000Z'), 0);
    assert.deepEqual(sessionWorkDb.listInterruptions(sessionId), []);
  });
});

test('a run in progress at shutdown is reported by the next start', { concurrency: false }, async () => {
  await withSession(async (sessionId) => {
    const server = startSessionWorkTracking();
    startRun(sessionId);
    server.stop();
    chatRunRegistry.clearAll();
    assert.deepEqual(sessionWorkDb.listInterruptions(sessionId), []);

    startSessionWorkTracking().stop();
    assert.equal(sessionWorkDb.listInterruptions(sessionId).length, 1);
    startSessionWorkTracking().stop();
    assert.equal(sessionWorkDb.listInterruptions(sessionId).length, 1);
  });
});

test('a run is on record from its start until its end, not until the next look', { concurrency: false }, async () => {
  await withSession(async (sessionId) => {
    // What a server that is killed right now leaves behind.
    const crash = () => sessionWorkDb.interruptOpenWork(new Date().toISOString());
    const server = startSessionWorkTracking();
    try {
      startRun(sessionId);
      chatRunRegistry.completeRun(sessionId, { exitCode: 0, reason: 'engine_completed' });
      assert.equal(crash(), 0, 'the reply finished before the crash');

      startRun(sessionId);
      assert.equal(crash(), 1);
      assert.deepEqual(sessionWorkDb.listInterruptions(sessionId).map((row) => row.certain), [true]);
    } finally {
      server.stop();
    }
  });
});

test('background work that may have ended unseen is only said to be possibly interrupted', { concurrency: false }, async (t) => {
  await withSession(async (sessionId) => {
    const { runtime } = providerRegistry.resolveProvider('claude');
    let working = true;
    t.mock.method(runtime as Required<typeof runtime>, 'listBackgroundWork', () => (working ? [{ sessionId, tasks: [] }] : []));
    const announce = () => chatRunRegistry.publishSessionEvent(sessionId, {
      id: 'strip', sessionId, provider: 'claude', kind: 'status', text: 'background_tasks', timestamp: new Date().toISOString(),
    } as NormalizedMessage);

    const server = startSessionWorkTracking();
    try {
      startRun(sessionId);
      chatRunRegistry.completeRun(sessionId, { exitCode: 0, reason: 'engine_completed' });
      assert.equal(sessionWorkDb.interruptOpenWork('2026-01-01T01:30:00.000Z'), 1);

      working = false;
      announce();
      working = true;
      announce();
      working = false;
      announce();
      assert.equal(sessionWorkDb.interruptOpenWork('2026-01-01T02:30:00.000Z'), 0, 'its end was announced');
    } finally {
      server.stop();
    }
    const history = await sessionsService.fetchHistory(sessionId);
    assert.equal(history.messages[2].summaryKey, 'taskNotices.serverRestartedUncertain');
  });
});

test('a provider that pages its own history is only asked for the rows around the page', { concurrency: false }, async (t) => {
  await withSession(async (sessionId) => {
    sessionsDb.createSession('paged', 'opencode', '/tmp/project', 'Paged');
    sessionsDb.assignProviderSessionId('paged', `native-${sessionId}`);
    const at = (minute: number, second = 0) => new Date(Date.UTC(2026, 0, 1, 0, minute, second)).toISOString();
    const rows = Array.from({ length: 60 }, (_, index) => ({
      id: `row-${index}`, sessionId: 'paged', provider: 'opencode', kind: 'text', role: 'assistant', content: `row ${index}`, timestamp: at(index),
    } as NormalizedMessage));
    const requested: Array<number | null | undefined> = [];
    t.mock.method(providerRegistry.resolveProvider('opencode').sessions, 'fetchHistory', async (_id: string, options: FetchHistoryOptions = {}) => {
      const { limit = null, offset = 0 } = options;
      requested.push(limit);
      const end = Math.max(0, rows.length - offset);
      const start = limit === null ? 0 : Math.max(0, end - limit);
      return { messages: rows.slice(start, end), total: rows.length, hasMore: start > 0, offset, limit };
    });
    // Before everything, inside, two in one gap, and after everything.
    for (const time of ['2025-12-31T00:00:00.000Z', at(20, 30), at(40, 10), at(40, 20), at(59, 30)]) {
      sessionWorkDb.setOpenWork([{ sessionId: 'paged', certain: true }]);
      sessionWorkDb.interruptOpenWork(time);
    }

    const whole = await sessionsService.fetchHistory('paged');
    assert.equal(whole.messages.length, 64, 'a notice with nothing before it is left out');
    assert.equal(whole.total, 64);
    const ids = whole.messages.map((row) => row.id);

    requested.length = 0;
    for (const limit of [1, 7, 20]) {
      for (let offset = 0; offset <= 64; offset += 1) {
        const page = await sessionsService.fetchHistory('paged', { limit, offset });
        const end = 64 - offset;
        assert.deepEqual(page.messages.map((row) => row.id), ids.slice(Math.max(0, end - limit), end), `limit ${limit}, offset ${offset}`);
        assert.equal(page.hasMore, end - limit > 0, `more than limit ${limit}, offset ${offset}`);
      }
    }
    assert.ok(requested.every((limit) => typeof limit === 'number' && limit <= 25), 'never the whole history');
  });
});
