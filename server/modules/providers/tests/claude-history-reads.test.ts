import assert from 'node:assert/strict';
import nodeFs from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { closeConnection, initializeDatabase, sessionsDb } from '@/modules/database/index.js';
import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { sessionsService } from '@/modules/providers/services/sessions.service.js';
import { chatRunRegistry } from '@/modules/websocket/index.js';
import type { AnyRecord, NormalizedMessage } from '@/shared/types.js';

const PROJECT_PATH = '/tmp/history-reads-project';

async function withIsolatedSessions(runTest: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'claude-history-reads-'));
  const previousDatabasePath = process.env.DATABASE_PATH;
  closeConnection();
  process.env.DATABASE_PATH = path.join(directory, 'auth.db');
  await initializeDatabase();
  try {
    await runTest(directory);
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

function createTranscript(directory: string, sessionId: string) {
  const transcriptPath = path.join(directory, `${sessionId}.jsonl`);
  let turn = 0;
  let parentUuid: string | null = null;
  const row = (uuid: string, second: number, fields: AnyRecord): string => {
    const record = {
      ...fields,
      uuid,
      parentUuid,
      sessionId,
      cwd: PROJECT_PATH,
      timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
    };
    parentUuid = uuid;
    return JSON.stringify(record);
  };
  return {
    transcriptPath,
    textTurn(text: string): string[] {
      turn += 1;
      return [
        row(`turn-${turn}-user`, turn * 10, { type: 'user', message: { role: 'user', content: [{ type: 'text', text }] } }),
        row(`turn-${turn}-assistant`, turn * 10 + 1, { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: `reply to ${text}` }] } }),
      ];
    },
    agentTurn(agentId: string): string[] {
      turn += 1;
      return [
        row(`turn-${turn}-call`, turn * 10, {
          type: 'assistant',
          message: { role: 'assistant', content: [{ type: 'tool_use', id: `toolu_${agentId}`, name: 'Agent', input: { description: `Task of ${agentId}` } }] },
        }),
        row(`turn-${turn}-result`, turn * 10 + 1, {
          type: 'user',
          message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: `toolu_${agentId}`, content: `Answer of ${agentId}` }] },
          toolUseResult: { status: 'completed', agentId, description: `Task of ${agentId}` },
        }),
      ];
    },
    async write(lines: string[]): Promise<void> {
      await writeFile(transcriptPath, lines.map((line) => `${line}\n`).join(''), 'utf8');
    },
  };
}

async function writeAgentTranscript(directory: string, sessionId: string, agentId: string): Promise<void> {
  const transcriptPath = path.join(directory, sessionId, 'subagents', `agent-${agentId}.jsonl`);
  await mkdir(path.dirname(transcriptPath), { recursive: true });
  await writeFile(transcriptPath, `${JSON.stringify({
    type: 'assistant',
    sessionId,
    timestamp: '2026-01-01T00:00:00.000Z',
    message: { role: 'assistant', model: 'claude-agent-model', content: [{ type: 'text', text: `${agentId} step 1` }] },
  })}\n`, 'utf8');
  await writeFile(transcriptPath.replace(/\.jsonl$/, '.meta.json'), JSON.stringify({ agentType: 'Explore', description: `Task of ${agentId}` }), 'utf8');
}

async function watchFileReads<T>(run: () => Promise<T>): Promise<{ result: T; files: string[] }> {
  const files: string[] = [];
  const createReadStream = nodeFs.createReadStream;
  (nodeFs as { createReadStream: unknown }).createReadStream = (
    filePath: nodeFs.PathLike,
    options?: Parameters<typeof createReadStream>[1],
  ) => {
    files.push(path.basename(String(filePath)));
    return createReadStream(filePath, options);
  };
  try {
    return { result: await run(), files: files.sort() };
  } finally {
    nodeFs.createReadStream = createReadStream;
  }
}

const contents = (messages: NormalizedMessage[]) =>
  messages.map((message) => (message.kind === 'tool_use' ? `card of ${message.subagent?.id}` : message.content));

const timelineOf = (message: NormalizedMessage | undefined) =>
  message?.subagentTools?.map((step) => step.content);

test('a page of history reads only the transcripts of agents shown on that page', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    const sessionId = 'deferred-agents-page';
    const transcript = createTranscript(directory, sessionId);
    await transcript.write([
      ...transcript.agentTurn('agent-a'),
      ...transcript.textTurn('one'),
      ...transcript.agentTurn('agent-b'),
    ]);
    await writeAgentTranscript(directory, sessionId, 'agent-a');
    await writeAgentTranscript(directory, sessionId, 'agent-b');
    sessionsDb.createSession(
      sessionId,
      'claude',
      PROJECT_PATH,
      'Agents on a page',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:01:00.000Z',
      transcript.transcriptPath,
    );

    const newest = await watchFileReads(() => sessionsService.fetchHistory(sessionId, { limit: 2, offset: 0 }));
    assert.deepEqual(contents(newest.result.messages), ['reply to one', 'card of agent-b']);
    assert.deepEqual(timelineOf(newest.result.messages[1]), ['agent-b step 1']);
    assert.equal(newest.result.messages[1]?.subagent?.type, 'Explore');
    assert.deepEqual(newest.files, ['agent-agent-b.jsonl', `${sessionId}.jsonl`]);

    const older = await watchFileReads(() => sessionsService.fetchHistory(sessionId, { limit: 2, offset: 2 }));
    assert.deepEqual(contents(older.result.messages), ['card of agent-a', 'one']);
    assert.deepEqual(timelineOf(older.result.messages[0]), ['agent-a step 1']);
    assert.deepEqual(older.files, ['agent-agent-a.jsonl']);

    const provider = new ClaudeSessionsProvider();
    const deferred = await provider.fetchHistory(sessionId, {
      providerSessionId: sessionId,
      transcriptPath: transcript.transcriptPath,
      deferSubagentTimelines: true,
    });
    assert.equal(deferred.messages[0]?.subagentTools, undefined);
    assert.equal(deferred.messages[0]?.subagent?.id, 'agent-a');
  });
});

test('an agent inside a cleared-context segment keeps its timeline only when paged into view', { concurrency: false }, async () => {
  await withIsolatedSessions(async (directory) => {
    const sessionId = 'deferred-cleared-agents';
    const index = (providerSessionId: string, transcriptPath: string) => sessionsDb.createSession(
      providerSessionId,
      'claude',
      PROJECT_PATH,
      'Cleared part',
      '2026-01-01T00:00:00.000Z',
      '2026-01-01T00:01:00.000Z',
      transcriptPath,
    );

    const first = createTranscript(directory, sessionId);
    await first.write([...first.agentTurn('agent-a'), ...first.textTurn('one')]);
    await writeAgentTranscript(directory, sessionId, 'agent-a');
    index(sessionId, first.transcriptPath);

    assert.deepEqual(await sessionsService.clearSessionContext(sessionId), { sessionId, cleared: true });

    const second = createTranscript(directory, 'second-context');
    await second.write([...second.textTurn('two'), ...second.agentTurn('agent-b')]);
    await writeAgentTranscript(directory, 'second-context', 'agent-b');
    sessionsDb.assignProviderSessionId(sessionId, 'second-context');
    index('second-context', second.transcriptPath);

    const middle = await watchFileReads(() => sessionsService.fetchHistory(sessionId, { limit: 3, offset: 2 }));
    assert.deepEqual(contents(middle.result.messages), ['reply to one', 'Context cleared', 'two']);
    assert.ok(!middle.files.some((name) => name.startsWith('agent-')));

    const oldest = await sessionsService.fetchHistory(sessionId, { limit: 1, offset: 6 });
    assert.deepEqual(contents(oldest.messages), ['card of agent-a']);
    assert.deepEqual(timelineOf(oldest.messages[0]), ['agent-a step 1']);

    const newest = await sessionsService.fetchHistory(sessionId, { limit: 1, offset: 0 });
    assert.deepEqual(contents(newest.messages), ['card of agent-b']);
    assert.deepEqual(timelineOf(newest.messages[0]), ['agent-b step 1']);
  });
});
