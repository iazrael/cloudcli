import assert from 'node:assert/strict';
import { appendFile, copyFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { ClaudeSessionsProvider } from '@/modules/providers/list/claude/claude-sessions.provider.js';
import { createTranscriptCache } from '@/modules/providers/list/claude/claude-transcript-cache.js';
import type { AnyRecord, FetchHistoryResult } from '@/shared/types.js';
import { compactProviderPayload, MAX_TRANSMITTED_SUBAGENT_ACTIVITIES } from '@/shared/utils.js';

const SESSION_ID = 'claude-native';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';

const jsonl = (rows: AnyRecord[]): string => rows.map((row) => `${JSON.stringify(row)}\n`).join('');

function message(uuid: string, second: number, role: 'user' | 'assistant', content: unknown, extra: AnyRecord = {}): AnyRecord {
  return {
    type: role,
    uuid,
    sessionId: SESSION_ID,
    timestamp: new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString(),
    message: { role, content },
    ...extra,
  };
}

async function withDirectory(run: (directory: string) => Promise<void>): Promise<void> {
  const directory = await mkdtemp(path.join(os.tmpdir(), 'claude-incremental-'));
  try {
    await run(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

test('a refresh adds appended rows and keeps earlier pages as they were', async () => {
  await withDirectory(async (directory) => {
    const transcriptPath = path.join(directory, `${SESSION_ID}.jsonl`);
    const agentPath = path.join(directory, SESSION_ID, 'subagents', 'agent-a1.jsonl');
    await mkdir(path.dirname(agentPath), { recursive: true });
    await writeFile(transcriptPath, jsonl([
      message('u1', 0, 'user', 'start'),
      message('a1', 1, 'assistant', [{ type: 'tool_use', id: 'launch', name: 'Agent', input: { prompt: 'go' } }]),
      message('r1', 2, 'user', [{ type: 'tool_result', tool_use_id: 'launch', content: 'Async agent launched' }], {
        toolUseResult: { agentId: 'a1', isAsync: true, status: 'async_launched' },
      }),
    ]));
    await writeFile(agentPath, jsonl([
      message('s1', 2, 'assistant', [{ type: 'tool_use', id: 'inner', name: 'Bash', input: { command: 'ls' } }]),
    ]));

    const read = (provider: ClaudeSessionsProvider): Promise<FetchHistoryResult> => provider.fetchHistory('app', {
      limit: null, offset: 0, providerSessionId: SESSION_ID, transcriptPath,
    });
    const launchCard = (page: FetchHistoryResult) => page.messages.find((row) => row.toolId === 'launch' && row.kind === 'tool_use');
    const provider = new ClaudeSessionsProvider();

    const first = await read(provider);
    const firstPage = JSON.stringify(first);
    assert.equal(launchCard(first)?.subagent?.status, 'stopped');
    assert.equal(launchCard(first)?.subagentTools?.[0].toolResult, undefined);

    await appendFile(agentPath, jsonl([
      message('s2', 3, 'user', [{ type: 'tool_result', tool_use_id: 'inner', content: 'x'.repeat(50_000) }]),
      message('s3', 4, 'assistant', [{ type: 'text', text: 'done' }]),
    ]));
    await appendFile(transcriptPath, jsonl([
      message('n1', 5, 'user', '<task-notification><tool-use-id>launch</tool-use-id><status>completed</status><result>The answer</result></task-notification>'),
    ]));

    const second = await read(provider);
    const card = launchCard(second);
    assert.equal(card?.subagent?.status, 'completed');
    assert.equal(card?.toolResult?.content, 'The answer');
    assert.equal(card?.subagent?.activityCount, 2);
    assert.match(card?.subagentTools?.[0].toolResult?.content ?? '', /^x+\n… 46000 more characters$/);
    assert.equal(JSON.stringify(first), firstPage, 'a page already handed out never changes');

    // A copy under another path is read from the start and must read the same.
    const copy = path.join(directory, 'copy');
    await mkdir(path.join(copy, SESSION_ID, 'subagents'), { recursive: true });
    await copyFile(transcriptPath, path.join(copy, `${SESSION_ID}.jsonl`));
    await copyFile(agentPath, path.join(copy, SESSION_ID, 'subagents', 'agent-a1.jsonl'));
    const cold = await provider.fetchHistory('app', {
      limit: null, offset: 0, providerSessionId: SESSION_ID, transcriptPath: path.join(copy, `${SESSION_ID}.jsonl`),
    });
    assert.deepEqual(cold, second);
  });
});

test('a long subagent keeps its newest activities and its full count', async () => {
  await withDirectory(async (directory) => {
    const transcriptPath = path.join(directory, `${SESSION_ID}.jsonl`);
    const agentPath = path.join(directory, SESSION_ID, 'subagents', 'agent-a1.jsonl');
    await mkdir(path.dirname(agentPath), { recursive: true });
    await writeFile(transcriptPath, jsonl([
      message('a1', 1, 'assistant', [{ type: 'tool_use', id: 'launch', name: 'Agent', input: {} }]),
      message('r1', 2, 'user', [{ type: 'tool_result', tool_use_id: 'launch', content: 'ok' }], { toolUseResult: { agentId: 'a1' } }),
    ]));
    const count = 3 * MAX_TRANSMITTED_SUBAGENT_ACTIVITIES + 7;
    await writeFile(agentPath, jsonl(Array.from({ length: count }, (_, index) => [
      message(`t${index}`, 2, 'assistant', [{ type: 'tool_use', id: `call-${index}`, name: 'Bash', input: {} }]),
      message(`o${index}`, 2, 'user', [{ type: 'tool_result', tool_use_id: `call-${index}`, content: `out-${index}` }]),
    ]).flat()));

    const page = await new ClaudeSessionsProvider().fetchHistory('app', {
      limit: null, offset: 0, providerSessionId: SESSION_ID, transcriptPath,
    });
    const card = page.messages.find((row) => row.kind === 'tool_use');
    assert.equal(card?.subagent?.activityCount, count);
    assert.equal(card?.subagentTools?.length, MAX_TRANSMITTED_SUBAGENT_ACTIVITIES);
    assert.equal(card?.subagentTools?.at(0)?.toolResult?.content, `out-${count - MAX_TRANSMITTED_SUBAGENT_ACTIVITIES}`);
    assert.equal(card?.subagentTools?.at(-1)?.toolResult?.content, `out-${count - 1}`);
  });
});

test('the transcript cache applies each row once, evicts by size and recovers from a failed read', async () => {
  await withDirectory(async (directory) => {
    let applied = 0;
    let fail = false;
    const cache = createTranscriptCache<string[]>({
      create: () => [],
      apply: (ids, record) => {
        if (fail && record.id === 'c') throw new Error('storage failed');
        applied += 1;
        ids.push(String(record.id));
      },
      measure: (ids) => ids.length,
    }, 4);
    const file = path.join(directory, 'one.jsonl');
    const other = path.join(directory, 'two.jsonl');
    const read = (filename: string) => cache.read(filename, (ids) => [...ids]);

    await writeFile(file, jsonl([{ id: 'a' }]));
    await read(file);
    await appendFile(file, jsonl([{ id: 'b' }, { id: 'c' }]));

    fail = true;
    await assert.rejects(read(file), /storage failed/);
    fail = false;
    assert.deepEqual(await Promise.all([read(file), read(file)]), [['a', 'b', 'c'], ['a', 'b', 'c']]);

    applied = 0;
    await read(file);
    assert.equal(applied, 0, 'an unchanged file parses nothing');

    await writeFile(other, jsonl([{ id: 'd' }, { id: 'e' }]));
    await read(other);
    await read(file);
    assert.equal(applied, 5, 'the older transcript was evicted and is read again');

    await assert.rejects(read(path.join(directory, 'missing.jsonl')), { code: 'ENOENT' });
  });
});

test('the copy of a picture in a structured read result becomes a file reference', () => {
  const source = { type: 'image', file: { base64: PNG, type: 'image/png', originalSize: 70 } };
  const compact = compactProviderPayload(source) as unknown as { file: AnyRecord };
  assert.match(String(compact.file.url), /^\/api\/assets\/images\/inline-[0-9a-f]+\.png$/);
  assert.equal('base64' in compact.file, false);
  assert.equal(compact.file.originalSize, 70);
  assert.equal(source.file.base64, PNG, 'the engine payload itself is untouched');
});
