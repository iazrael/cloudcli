import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { ClaudeSessionSynchronizer } from '@/modules/providers/list/claude/claude-session-synchronizer.provider.js';
import { createProviderRuntimeService } from '@/modules/providers/services/provider-runtime.service.js';
import { providerTokenUsageService } from '@/modules/providers/services/provider-token-usage.service.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';

const PROJECT_PATH = '/tmp/context-clear-project';

/** Runs one test against a fresh database and a scratch transcript folder. */
async function withIsolatedSessions(runTest: (transcriptDirectory: string) => Promise<void>): Promise<void> {
  const previousDatabasePath = process.env.DATABASE_PATH;
  const tempDirectory = await mkdtemp(path.join(os.tmpdir(), 'context-clear-'));

  closeConnection();
  process.env.DATABASE_PATH = path.join(tempDirectory, 'auth.db');
  await initializeDatabase();

  try {
    await runTest(tempDirectory);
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

/** Writes a Claude transcript of alternating user/assistant text rows and returns its path. */
async function writeClaudeTranscript(
  directory: string,
  providerSessionId: string,
  texts: string[],
): Promise<string> {
  const rows = texts.map((text, ordinal) => {
    const role = ordinal % 2 === 0 ? 'user' : 'assistant';
    return {
      type: role,
      uuid: `${providerSessionId}-row-${ordinal}`,
      parentUuid: ordinal === 0 ? null : `${providerSessionId}-row-${ordinal - 1}`,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, ordinal)).toISOString(),
      sessionId: providerSessionId,
      cwd: PROJECT_PATH,
      message: { role, content: [{ type: 'text', text }] },
    };
  });
  const transcriptPath = path.join(directory, `${providerSessionId}.jsonl`);
  await writeFile(transcriptPath, `${rows.map((row) => JSON.stringify(row)).join('\n')}\n`, 'utf8');
  return transcriptPath;
}

/** Indexes a transcript the way the Claude synchronizer does for a session found on disk. */
function indexTranscript(providerSessionId: string, transcriptPath: string): void {
  sessionsDb.createSession(
    providerSessionId,
    'claude',
    PROJECT_PATH,
    'Context clear conversation',
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:10.000Z',
    transcriptPath,
  );
}

const isAppError = (code: string, statusCode: number) => (error: unknown): boolean => {
  const typedError = error as { code?: string; statusCode?: number };
  return typedError.code === code && typedError.statusCode === statusCode;
};

test('clearing context keeps the history and starts the next run on a new provider session', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    const sessionId = 'first-context';
    const firstTranscript = await writeClaudeTranscript(directory, sessionId, ['one', 'reply one']);
    indexTranscript(sessionId, firstTranscript);

    const before = await sessionsService.fetchHistory(sessionId);
    assert.ok(before.messages[0].transcriptAnchorId, 'the live context can be edited and forked from');

    assert.deepEqual(await sessionsService.clearSessionContext(sessionId), { sessionId, cleared: true });

    // The next run resumes nothing, and nothing has been used on the new context.
    assert.equal(sessionsService.resolveProviderSessionId(sessionId), null);
    const usage = await providerTokenUsageService.getSessionTokenUsage(sessionId);
    assert.equal(usage.used, 0);

    const cleared = await sessionsService.fetchHistory(sessionId);
    assert.deepEqual(cleared.messages.map((message) => message.content), ['one', 'reply one', 'Context cleared']);
    assert.equal(cleared.messages[2].contextCleared, true);
    assert.equal(cleared.total, 3);
    assert.equal(cleared.tokenUsage, null);
    assert.ok(
      cleared.messages.every((message) => message.transcriptAnchorId === undefined),
      'rows above the marker cannot be edited or forked from',
    );
    assert.ok(cleared.messages.every((message) => message.sessionId === sessionId));

    // The next run announces its own provider session and the indexer finds its file.
    const secondTranscript = await writeClaudeTranscript(directory, 'second-context', ['two', 'reply two']);
    sessionsDb.assignProviderSessionId(sessionId, 'second-context');
    indexTranscript('second-context', secondTranscript);

    const session = sessionsDb.getSessionById(sessionId);
    assert.equal(session?.provider_session_id, 'second-context');
    assert.equal(session?.jsonl_path, secondTranscript);
    assert.equal(sessionsDb.getAllSessions().length, 1, 'the conversation is still one session');

    const stitched = await sessionsService.fetchHistory(sessionId);
    assert.deepEqual(
      stitched.messages.map((message) => message.content),
      ['one', 'reply one', 'Context cleared', 'two', 'reply two'],
    );
    assert.ok(stitched.messages[3].transcriptAnchorId, 'the new context can be edited and forked from');

    // Pages are cut from the whole conversation, across the marker.
    const page = await sessionsService.fetchHistory(sessionId, { limit: 2, offset: 2 });
    assert.deepEqual(page.messages.map((message) => message.content), ['reply one', 'Context cleared']);
    assert.equal(page.total, 5);
    assert.equal(page.hasMore, true);

    // A second clear adds a second part, in order.
    await sessionsService.clearSessionContext(sessionId);
    const twice = await sessionsService.fetchHistory(sessionId);
    assert.deepEqual(
      twice.messages.map((message) => message.content),
      ['one', 'reply one', 'Context cleared', 'two', 'reply two', 'Context cleared'],
    );
  });
});

test('every cleared-context page equals the full snapshot sliced from the tail', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    const sessionId = 'page-test';
    for (const [i, texts] of [['a', 'b'], [], ['c', 'd'], ['e']].entries()) {
      const nativeId = i ? `page-test-${i}` : sessionId;
      if (i) sessionsDb.assignProviderSessionId(sessionId, nativeId);
      indexTranscript(nativeId, await writeClaudeTranscript(directory, nativeId, texts));
      if (i < 3) await sessionsService.clearSessionContext(sessionId);
    }
    const all = await sessionsService.fetchHistory(sessionId);
    assert.deepEqual(all.messages.map(row => row.content), ['a', 'b', 'Context cleared', 'Context cleared', 'c', 'd', 'Context cleared', 'e']);
    for (const offset of [0, 1, 2, 3, 4, 6, 8, 12]) {
      for (const limit of [0, 1, 2, 5, 20, null]) {
        const end = Math.max(0, all.total - offset);
        const start = limit === null ? 0 : Math.max(0, end - limit);
        const page = await sessionsService.fetchHistory(sessionId, { limit, offset });
        assert.deepEqual(page, {
          ...all, offset, limit, messages: all.messages.slice(start, end), hasMore: start > 0,
        });
      }
    }
  });
});

test('the indexer leaves a cleared transcript with the session that left it', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    // Discovered from disk: the app id is the transcript's own id.
    const sessionId = 'disk-session';
    const transcriptPath = await writeClaudeTranscript(directory, sessionId, ['one', 'reply one']);
    indexTranscript(sessionId, transcriptPath);
    await sessionsService.clearSessionContext(sessionId);

    assert.equal(await new ClaudeSessionSynchronizer().synchronizeFile(transcriptPath), null);

    const session = sessionsDb.getSessionById(sessionId);
    assert.equal(session?.provider_session_id, null, 'the session was not handed back its cleared context');
    assert.equal(sessionsDb.getAllSessions().length, 1);
  });
});

test('clearing a session that has not run changes nothing', { concurrency: false }, async () => {
  await withIsolatedSessions(async () => {
    sessionsDb.createAppSession('fresh-session', 'claude', PROJECT_PATH);

    assert.deepEqual(
      await sessionsService.clearSessionContext('fresh-session'),
      { sessionId: 'fresh-session', cleared: false },
    );
    assert.deepEqual(sessionsDb.getClearedContextSegments('fresh-session'), []);
  });
});

test('clearing context is refused while the session is working', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    const sessionId = 'busy-session';
    indexTranscript(sessionId, await writeClaudeTranscript(directory, sessionId, ['one', 'reply one']));
    chatRunRegistry.startRun({
      appSessionId: sessionId, provider: 'claude', providerSessionId: sessionId, connection: null, userId: null,
    });

    await assert.rejects(sessionsService.clearSessionContext(sessionId), isAppError('SESSION_BUSY', 409));
    assert.equal(sessionsDb.getSessionById(sessionId)?.provider_session_id, sessionId);
  });
});

test('clearing context is refused for a retired provider, and for an unknown session', { concurrency: false }, async () => {
  await withIsolatedSessions(async () => {
    sessionsDb.createAppSession('cursor-session', 'cursor', PROJECT_PATH);
    sessionsDb.assignProviderSessionId('cursor-session', 'cursor-thread');

    await assert.rejects(
      sessionsService.clearSessionContext('cursor-session'),
      isAppError('PROVIDER_RETIRED', 410),
    );
    assert.equal(sessionsDb.getSessionById('cursor-session')?.provider_session_id, 'cursor-thread');

    // Real stored owner wins over a caller naming Claude, even for a native ID.
    const runtime = createProviderRuntimeService({
      resolveProvider: () => assert.fail('a historical run must not resolve a live runtime'),
    });
    for (const sessionId of ['cursor-session', 'cursor-thread']) {
      await assert.rejects(
        runtime.getRunner('claude')('resume', { sessionId }, { send() {} }),
        isAppError('PROVIDER_RETIRED', 410),
      );
    }


    await assert.rejects(sessionsService.clearSessionContext('missing'), isAppError('SESSION_NOT_FOUND', 404));
  });
});

test('a session cleared before its transcript was indexed gets its history once the indexer sees the file', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    // Created by the app and run once; the watcher has not reached its file yet.
    const sessionId = 'app-session';
    sessionsDb.createAppSession(sessionId, 'claude', PROJECT_PATH);
    sessionsDb.assignProviderSessionId(sessionId, 'unindexed-context');
    const transcriptPath = await writeClaudeTranscript(directory, 'unindexed-context', ['one', 'reply one']);

    assert.deepEqual(await sessionsService.clearSessionContext(sessionId), { sessionId, cleared: true });

    assert.equal(await new ClaudeSessionSynchronizer().synchronizeFile(transcriptPath), null);
    assert.equal(sessionsDb.getAllSessions().length, 1, 'the cleared transcript is not listed as its own session');

    const history = await sessionsService.fetchHistory(sessionId);
    assert.deepEqual(history.messages.map((message) => message.content), ['one', 'reply one', 'Context cleared']);
  });
});

test('Antigravity keeps repeated step indices distinct across clears', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    const previous = process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
    process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR = directory;
    try {
      const sessionId = 'agy-clear-app';
      sessionsDb.createAppSession(sessionId, 'antigravity', PROJECT_PATH);
      for (const id of ['first', 'second']) {
        const logs = path.join(directory, 'brain', id, '.system_generated', 'logs');
        await mkdir(logs, { recursive: true });
        await writeFile(path.join(logs, 'transcript.jsonl'), JSON.stringify({
          step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', status: 'DONE',
          created_at: '2026-12-24T00:00:00Z', content: `<USER_REQUEST>\n${id}\n</USER_REQUEST>`,
        }) + '\n');
        sessionsDb.assignProviderSessionId(sessionId, id);
        assert.equal((await sessionsService.clearSessionContext(sessionId)).cleared, true);
        assert.equal(sessionsService.resolveProviderSessionId(sessionId), null);
        assert.equal((await sessionsService.clearSessionContext(sessionId)).cleared, false);
      }
      const history = await sessionsService.fetchHistory(sessionId);
      assert.equal(history.tokenUsage, null);
      assert.deepEqual(history.messages.map(row => row.content), ['first', 'Context cleared', 'second', 'Context cleared']);
      assert.equal(new Set(history.messages.map(row => row.id)).size, 4);
    } finally {
      if (previous === undefined) delete process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR;
      else process.env.CLOUDCLI_ANTIGRAVITY_DATA_DIR = previous;
    }
  });
});
