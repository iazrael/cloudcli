import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, getConnection, initializeDatabase, scheduledMessagesDb, sessionsDb, userDb } from '@/modules/database/index.js';
import { dispatchDueScheduledMessages } from '@/modules/scheduled-messages/services/scheduled-message-dispatcher.service.js';
import { scheduledMessagesService } from '@/modules/scheduled-messages/services/scheduled-messages.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import { AppError } from '@/shared/utils.js';

const SESSION_ID = 'scheduled-session';

async function withIsolatedDatabase(runTest: (userId: number) => void | Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(tmpdir(), 'scheduled-messages-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    const user = userDb.createUser('scheduler', 'hash');
    sessionsDb.createAppSession(SESSION_ID, 'claude', tempDirectory, 'Scheduled session');
    await runTest(Number(user.id));
  } finally {
    chatRunRegistry.clearAll();
    closeConnection();
    if (previousDatabasePath === undefined) {
      delete process.env.DATABASE_PATH;
    } else {
      process.env.DATABASE_PATH = previousDatabasePath;
    }
    await rm(tempDirectory, { recursive: true, force: true });
  }
}

type RunCall = { provider: string; command: string; options: Record<string, unknown> };

function createRuntime(
  runs: RunCall[],
  behaviour: 'ok' | 'throw' = 'ok',
  aborts: string[] = [],
) {
  return {
    hasRuntime: () => true,
    hasBackgroundWork: () => false,
    run: async (provider: string, command: string, options: Record<string, unknown>) => {
      if (behaviour === 'throw') {
        throw new Error('provider exploded');
      }
      runs.push({ provider, command, options });
    },
    abort: async (_provider: string, sessionId: string) => {
      aborts.push(sessionId);
      return true;
    },
  } as never;
}

test('a message due in the past is sent on the next pass, not skipped', async () => {
  await withIsolatedDatabase(async (userId) => {
    // The server was down when this came due.
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'run the nightly checks',
      scheduledFor: new Date(Date.now() - 60_000).toISOString(),
    });

    const runs: RunCall[] = [];
    const sent = await dispatchDueScheduledMessages(createRuntime(runs));

    assert.equal(sent, 1);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].command, 'run the nightly checks');
    assert.equal(scheduledMessagesDb.listForSession(userId, SESSION_ID)[0].status, 'sent');
  });
});

test('a due message interrupts a run in progress instead of failing', async () => {
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'the schedule wins',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });
    chatRunRegistry.startRun({
      appSessionId: SESSION_ID,
      provider: 'claude',
      providerSessionId: null,
      connection: null,
      userId,
    });

    const runs: RunCall[] = [];
    const aborts: string[] = [];
    assert.equal(await dispatchDueScheduledMessages(createRuntime(runs, 'ok', aborts)), 1);

    assert.deepEqual(aborts, [SESSION_ID]);
    assert.equal(runs.length, 1);
    assert.equal(runs[0].command, 'the schedule wins');
    assert.equal(scheduledMessagesDb.listForSession(userId, SESSION_ID)[0].status, 'sent');
  });
});

test('a message that is not due yet is left alone', async () => {
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'later',
      scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const runs: RunCall[] = [];
    assert.equal(await dispatchDueScheduledMessages(createRuntime(runs)), 0);
    assert.equal(runs.length, 0);
    assert.equal(scheduledMessagesDb.listForSession(userId, SESSION_ID)[0].status, 'pending');
  });
});

test('a due message is claimed once, so overlapping passes cannot double-send it', async () => {
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'only once',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });

    const runs: RunCall[] = [];
    const runtime = createRuntime(runs);
    await Promise.all([
      dispatchDueScheduledMessages(runtime),
      dispatchDueScheduledMessages(runtime),
    ]);

    assert.equal(runs.length, 1);
  });
});

test('the composer settings it was scheduled with travel with it', async () => {
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'with options',
      options: { model: 'claude-opus-5', permissionMode: 'plan' },
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });

    const runs: RunCall[] = [];
    await dispatchDueScheduledMessages(createRuntime(runs));

    assert.equal(runs[0].options.model, 'claude-opus-5');
    assert.equal(runs[0].options.permissionMode, 'plan');
  });
});

test('a provider failure is recorded on the message instead of vanishing', async () => {
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'will fail',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });

    await dispatchDueScheduledMessages(createRuntime([], 'throw'));

    const row = scheduledMessagesDb.listForSession(userId, SESSION_ID)[0];
    assert.equal(row.status, 'failed');
    assert.match(row.failure_reason ?? '', /provider exploded/);
  });
});

test('a deferred turn keeps the scheduled message pending instead of failing it', async () => {
  await withIsolatedDatabase(async (userId) => {
    // Claude with live background work refuses to take the input rather than
    // kill the work. Nothing was sent, so the message must stay deliverable —
    // the same treatment queued messages get — instead of being recorded as
    // failed and never retried.
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'fires while background work runs',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });

    const deferred = {
      hasRuntime: () => true,
      hasBackgroundWork: () => true,
      // The deferred rejection only surfaces for runtimes that declare input
      // acceptance — the deferred throw is exactly that path's refusal.
      supportsInputAcceptance: () => true,
      run: async () => {
        throw new AppError('Background work is still running.', { code: 'PROVIDER_INPUT_DEFERRED', statusCode: 409 });
      },
      abort: async () => true,
    } as never;
    await dispatchDueScheduledMessages(deferred);

    const row = scheduledMessagesDb.listForSession(userId, SESSION_ID)[0];
    assert.equal(row.status, 'pending');
    assert.equal(row.failure_reason, null);

    // The background work eventually ends; the next pass delivers.
    const runs: RunCall[] = [];
    assert.equal(await dispatchDueScheduledMessages(createRuntime(runs)), 1);
    assert.equal(scheduledMessagesDb.listForSession(userId, SESSION_ID)[0].status, 'sent');
    assert.equal(runs.length, 1);
  });
});

test('a cancelled message never fires', async () => {
  await withIsolatedDatabase(async (userId) => {
    const scheduled = scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'never mind',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });
    scheduledMessagesService.cancel(userId, scheduled.id);

    const runs: RunCall[] = [];
    assert.equal(await dispatchDueScheduledMessages(createRuntime(runs)), 0);
    assert.equal(runs.length, 0);
  });
});

test('a failed message can be dismissed, and stays dismissed', async () => {
  await withIsolatedDatabase(async (userId) => {
    const scheduled = scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'will fail',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });
    await dispatchDueScheduledMessages(createRuntime([], 'throw'));
    assert.equal(scheduledMessagesDb.listForSession(userId, SESSION_ID)[0].status, 'failed');

    scheduledMessagesService.cancel(userId, scheduled.id);

    assert.equal(scheduledMessagesDb.listForSession(userId, SESSION_ID)[0].status, 'cancelled');
  });
});

test('cancelling something that already fired is refused', async () => {
  await withIsolatedDatabase(async (userId) => {
    const scheduled = scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'gone',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });
    await dispatchDueScheduledMessages(createRuntime([]));

    assert.throws(
      () => scheduledMessagesService.cancel(userId, scheduled.id),
      (error: Error & { code?: string }) => error.code === 'SCHEDULED_MESSAGE_NOT_PENDING',
    );
  });
});

test('one user cannot cancel another user\'s scheduled message', async () => {
  await withIsolatedDatabase(async (userId) => {
    const scheduled = scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'mine',
      scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
    });

    assert.throws(
      () => scheduledMessagesService.cancel(userId + 1, scheduled.id),
      (error: Error & { code?: string }) => error.code === 'SCHEDULED_MESSAGE_NOT_PENDING',
    );
    assert.equal(scheduledMessagesDb.listForSession(userId, SESSION_ID)[0].status, 'pending');
  });
});

test('the pending list carries each session\'s workspace context', async () => {
  await withIsolatedDatabase(async (userId) => {
    const sessionB = 'scheduled-session-context';
    const projectB = await mkdtemp(path.join(tmpdir(), 'scheduled-messages-ctx-'));
    sessionsDb.createAppSession(sessionB, 'codex', projectB, 'Context session');

    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'in the base session',
      scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
    });
    scheduledMessagesService.schedule({
      userId,
      sessionId: sessionB,
      content: 'in session b',
      scheduledFor: new Date(Date.now() + 3_600_000).toISOString(),
    });

    const pending = scheduledMessagesService.listPending(userId);
    assert.equal(pending.length, 2);

    const baseRow = pending.find((message) => message.sessionId === SESSION_ID);
    assert.equal(baseRow?.provider, 'claude');
    assert.equal(baseRow?.sessionTitle, 'Scheduled session');
    assert.equal(baseRow?.projectPath, process.env.DATABASE_PATH ? path.dirname(process.env.DATABASE_PATH) : null);

    const rowB = pending.find((message) => message.sessionId === sessionB);
    assert.equal(rowB?.provider, 'codex');
    assert.equal(rowB?.sessionTitle, 'Context session');
    assert.equal(rowB?.projectPath, projectB);

    await rm(projectB, { recursive: true, force: true });
  });
});

test('scheduling validates its input', async () => {
  await withIsolatedDatabase(async (userId) => {
    const base = { userId, sessionId: SESSION_ID, scheduledFor: new Date(Date.now() + 1000).toISOString() };

    assert.throws(
      () => scheduledMessagesService.schedule({ ...base, content: '   ' }),
      (error: Error & { code?: string }) => error.code === 'CONTENT_REQUIRED',
    );
    assert.throws(
      () => scheduledMessagesService.schedule({ ...base, content: 'hi', scheduledFor: 'not a date' }),
      (error: Error & { code?: string }) => error.code === 'INVALID_SCHEDULE_TIME',
    );
    assert.throws(
      () => scheduledMessagesService.schedule({
        ...base,
        content: 'hi',
        scheduledFor: new Date(Date.now() + 400 * 24 * 3600 * 1000).toISOString(),
      }),
      (error: Error & { code?: string }) => error.code === 'SCHEDULE_TOO_FAR_AHEAD',
    );
    assert.throws(
      () => scheduledMessagesService.schedule({ ...base, sessionId: 'nope', content: 'hi' }),
      (error: Error & { code?: string }) => error.code === 'SESSION_NOT_FOUND',
    );
  });
});

test('due messages across multiple sessions and projects start concurrently without waiting for a long turn to finish', async () => {
  await withIsolatedDatabase(async (userId) => {
    const sessionB = 'scheduled-session-project-b';
    const sessionC = 'scheduled-session-project-c';
    // The dispatch diagnoses a missing project folder before starting the
    // runtime, so the two extra projects need real directories.
    const projectB = await mkdtemp(path.join(tmpdir(), 'scheduled-messages-b-'));
    const projectC = await mkdtemp(path.join(tmpdir(), 'scheduled-messages-c-'));
    sessionsDb.createAppSession(sessionB, 'claude', projectB, 'Project B session');
    sessionsDb.createAppSession(sessionC, 'claude', projectC, 'Project C session');

    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'long task in project a',
      scheduledFor: new Date(Date.now() - 3_000).toISOString(),
    });
    scheduledMessagesService.schedule({
      userId,
      sessionId: sessionB,
      content: 'task in project b',
      scheduledFor: new Date(Date.now() - 2_000).toISOString(),
    });
    scheduledMessagesService.schedule({
      userId,
      sessionId: sessionC,
      content: 'task in project c',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });

    let finishFirstTurn!: () => void;
    const firstTurnBlocked = new Promise<void>((resolve) => {
      finishFirstTurn = resolve;
    });

    const runs: RunCall[] = [];
    const runtime = {
      hasRuntime: () => true,
      hasBackgroundWork: () => false,
      run: async (provider: string, command: string, options: Record<string, unknown>) => {
        runs.push({ provider, command, options });
        if (command === 'long task in project a') {
          await firstTurnBlocked;
        }
      },
      abort: async () => true,
    } as never;

    let timeoutHandle: ReturnType<typeof setTimeout> | null = null;
    try {
      const sent = await Promise.race([
        dispatchDueScheduledMessages(runtime),
        new Promise<number>((_, reject) => {
          timeoutHandle = setTimeout(
            () => reject(new Error('dispatchDueScheduledMessages hung waiting for long turn')),
            500,
          );
        }),
      ]);

      assert.equal(sent, 3);
      assert.deepEqual(
        runs.map((run) => run.command),
        ['long task in project a', 'task in project b', 'task in project c'],
      );
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
      finishFirstTurn();
      await new Promise((resolve) => setImmediate(resolve));
      await rm(projectB, { recursive: true, force: true });
      await rm(projectC, { recursive: true, force: true });
    }
  });
});

test('a subsequent poll pass dispatches newly due messages for other sessions while an earlier session turn is still running', async () => {
  await withIsolatedDatabase(async (userId) => {
    const sessionB = 'scheduled-session-next-poll';
    const projectB = await mkdtemp(path.join(tmpdir(), 'scheduled-messages-b-'));
    sessionsDb.createAppSession(sessionB, 'claude', projectB, 'Project B session');

    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'first poll long turn',
      scheduledFor: new Date(Date.now() - 2_000).toISOString(),
    });

    let finishFirstTurn!: () => void;
    const firstTurnBlocked = new Promise<void>((resolve) => {
      finishFirstTurn = resolve;
    });

    const runs: RunCall[] = [];
    const runtime = {
      hasRuntime: () => true,
      hasBackgroundWork: () => false,
      run: async (provider: string, command: string, options: Record<string, unknown>) => {
        runs.push({ provider, command, options });
        if (command === 'first poll long turn') {
          await firstTurnBlocked;
        }
      },
      abort: async () => true,
    } as never;

    try {
      assert.equal(await dispatchDueScheduledMessages(runtime), 1);
      assert.equal(runs.length, 1);
      assert.equal(chatRunRegistry.isProcessing(SESSION_ID), true);

      scheduledMessagesService.schedule({
        userId,
        sessionId: sessionB,
        content: 'second poll other project',
        scheduledFor: new Date(Date.now() - 1_000).toISOString(),
      });

      assert.equal(await dispatchDueScheduledMessages(runtime), 1);
      assert.deepEqual(
        runs.map((run) => run.command),
        ['first poll long turn', 'second poll other project'],
      );
    } finally {
      finishFirstTurn();
      await new Promise((resolve) => setImmediate(resolve));
      await rm(projectB, { recursive: true, force: true });
    }
  });
});

test('multiple due messages for the same session run sequentially without aborting each other or marking queued-behind messages as sent early', async () => {
  await withIsolatedDatabase(async (userId) => {
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'step 1',
      scheduledFor: new Date(Date.now() - 2_000).toISOString(),
    });
    scheduledMessagesService.schedule({
      userId,
      sessionId: SESSION_ID,
      content: 'step 2',
      scheduledFor: new Date(Date.now() - 1_000).toISOString(),
    });

    let finishStep1!: () => void;
    const step1Blocked = new Promise<void>((resolve) => {
      finishStep1 = resolve;
    });

    const runs: RunCall[] = [];
    const aborts: string[] = [];
    const runtime = {
      hasRuntime: () => true,
      hasBackgroundWork: () => false,
      run: async (provider: string, command: string, options: Record<string, unknown>) => {
        runs.push({ provider, command, options });
        if (command === 'step 1') {
          await step1Blocked;
        }
      },
      abort: async (_provider: string, sessionId: string) => {
        aborts.push(sessionId);
        return true;
      },
    } as never;

    try {
      assert.equal(await dispatchDueScheduledMessages(runtime), 1);
      assert.deepEqual(runs.map((run) => run.command), ['step 1']);
      assert.deepEqual(aborts, []);

      const rowsDuringStep1 = scheduledMessagesDb.listForSession(userId, SESSION_ID);
      assert.equal(rowsDuringStep1[0].status, 'sent');
      assert.equal(rowsDuringStep1[1].status, 'pending');

      // An overlapping pass while step 1 is still running must not claim step 2 early or abort step 1.
      assert.equal(await dispatchDueScheduledMessages(runtime), 0);
      assert.deepEqual(runs.map((run) => run.command), ['step 1']);
      assert.deepEqual(aborts, []);
    } finally {
      finishStep1();
    }

    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    assert.deepEqual(runs.map((run) => run.command), ['step 1', 'step 2']);
    assert.deepEqual(aborts, []);
    const rowsAfterBoth = scheduledMessagesDb.listForSession(userId, SESSION_ID);
    assert.equal(rowsAfterBoth[0].status, 'sent');
    assert.equal(rowsAfterBoth[1].status, 'sent');
  });
});


test('due claim preserves tie order, busy sessions, provider retirement and pending remainder without loading their payloads', async (t) => {
  await withIsolatedDatabase(async (userId) => {
    const db = getConnection();
    const now = new Date('2026-01-01T12:00:00.000Z');
    const due = new Date(now.getTime() - 1000);
    const sessionB = 'due-b';
    const busy = 'due-busy';
    const retired = 'due-retired';
    const workspace = sessionsDb.getSessionById(SESSION_ID)?.project_path;
    assert.ok(workspace);
    sessionsDb.createAppSession(sessionB, 'claude', workspace, 'Other');
    sessionsDb.createAppSession(busy, 'claude', workspace, 'Busy');
    sessionsDb.createAppSession(retired, 'claude', workspace, 'Retired');
    db.prepare("UPDATE sessions SET provider='cursor' WHERE session_id=?").run(retired);
    const make = (sessionId: string, name: string, when = due) => scheduledMessagesDb.create({
      userId, sessionId, content: name + ' body '.repeat(100), options: { title: name }, scheduledFor: when,
    });
    const first = make(SESSION_ID, 'A1');
    const blocked = make(busy, 'busy');
    const other = make(sessionB, 'B1');
    const later = make(SESSION_ID, 'A2');
    const old = make(retired, 'retired');
    const future = make(sessionB, 'future', new Date(now.getTime() + 1000));
    for (let n = 0; n < 10; n++) make(SESSION_ID, 'backlog-' + n);
    // SQLite rowids are 64-bit integers; two-phase keys must not lose precision.
    db.prepare('UPDATE scheduled_messages SET rowid=9007199254740993 WHERE id=?').run(other.id);

    const prepare = db.prepare.bind(db);
    let loaded = 0;
    const spy = t.mock.method(db, 'prepare', (sql: string) => {
      const stmt = prepare(sql);
      if (/^\s*(?:WITH\b[\s\S]*?)?SELECT\b/i.test(sql) && sql.includes('scheduled_messages') && sql.includes('content') && sql.includes('options')) {
        const all = stmt.all.bind(stmt);
        t.mock.method(stmt, 'all', (...params: unknown[]) => {
          const rows = all(...params);
          loaded += rows.length;
          return rows;
        });
      }
      return stmt;
    });
    const claimed = scheduledMessagesDb.claimDue(now, new Set([busy]));
    spy.mock.restore();
    assert.deepEqual(claimed.map(row => row.id), [first.id, other.id]);
    assert.ok(claimed.every(row => row.status === 'pending'), 'returned rows are the pre-claim snapshots');
    assert.deepEqual(claimed.map(row => row.content), [first.content, other.content]);
    assert.equal(loaded, 2, 'only the two winners may materialize complete content and options');
    const rows = prepare('SELECT id, status FROM scheduled_messages').all() as { id: string; status: string }[];
    const states = new Map(rows.map(row => [row.id, row.status]));
    assert.equal(states.get(first.id), 'sent');
    assert.equal(states.get(other.id), 'sent');
    for (const row of [blocked, later, old, future]) assert.equal(states.get(row.id), 'pending');
    assert.equal(rows.filter(row => row.status === 'sent').length, 2);
    assert.equal(scheduledMessagesDb.claimNextDueForSession(SESSION_ID, now)?.id, later.id);
  });
});

test('a session drain stops on background deferral and preserves its next pending messages', async () => {
  await withIsolatedDatabase(async (userId) => {
    const now = new Date();
    for (const [index, content] of ['first', 'deferred', 'last'].entries()) {
      scheduledMessagesService.schedule({
        userId, sessionId: SESSION_ID, content,
        scheduledFor: new Date(now.getTime() - 3000 + index).toISOString(),
      });
    }
    let releaseFirst!: () => void;
    const firstBlocked = new Promise<void>(resolve => { releaseFirst = resolve; });
    const runs: string[] = [];
    const runtime = {
      hasRuntime: () => true,
      hasBackgroundWork: () => true,
      supportsInputAcceptance: () => true,
      run: async (_provider: string, command: string, options: Record<string, unknown>) => {
        runs.push(command);
        if (command === 'first') {
          if (typeof options.onInputAccepted === 'function') options.onInputAccepted();
          await firstBlocked;
        } else if (command === 'deferred') {
          throw new AppError('Still busy', { code: 'PROVIDER_INPUT_DEFERRED', statusCode: 409 });
        }
      },
      abort: async () => true,
    } as never;
    try {
      // This pass must not wait for the blocked first turn.
      assert.equal(await dispatchDueScheduledMessages(runtime, now), 1);
      assert.deepEqual(runs, ['first']);
      assert.equal(await dispatchDueScheduledMessages(runtime, now), 0);
      releaseFirst();
      for (let tick = 0; tick < 8; tick++) await new Promise(resolve => setImmediate(resolve));
      const rows = scheduledMessagesDb.listForSession(userId, SESSION_ID);
      assert.deepEqual(rows.map(r => [r.content, r.status]), [['first', 'sent'], ['deferred', 'pending'], ['last', 'pending']]);
      assert.deepEqual(runs, ['first', 'deferred']);
      // Lease released after deferral: the next poll can drain the saved rows.
      const successful: RunCall[] = [];
      assert.equal(await dispatchDueScheduledMessages(createRuntime(successful), now), 2);
      assert.deepEqual(successful.map(run => run.command), ['deferred', 'last']);
    } finally {
      releaseFirst();
    }
  });
});

test('retired provider messages remain pending across restart; new sends and background claims are blocked', async () => {
  await withIsolatedDatabase(async (userId) => {
    const sessionId = 'historical-cursor';
    sessionsDb.createAppSession(sessionId, 'cursor', '/synthetic', 'Stored conversation');
    const when = new Date(0);
    const row = scheduledMessagesDb.create({ userId, sessionId, content: 'do not replay', options: {}, scheduledFor: when });
    closeConnection();
    await initializeDatabase();
    assert.throws(() => scheduledMessagesService.schedule({
      userId, sessionId, content: 'not allowed', scheduledFor: when.toISOString(),
    }), { code: 'PROVIDER_RETIRED', statusCode: 410 });
    const runs: RunCall[] = [];
    assert.equal(await dispatchDueScheduledMessages(createRuntime(runs)), 0);
    assert.equal(scheduledMessagesDb.claimNextDueForSession(sessionId, new Date()), null);
    assert.deepEqual(scheduledMessagesDb.listForSession(userId, sessionId), [row]);
    assert.deepEqual(runs, []);
  });
});
