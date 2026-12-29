import test from 'node:test';
import assert from 'node:assert/strict';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';

import { createVoiceReportTool } from '../list/claude/claude-voice-report.js';
test('Claude SDK built-in server speaks real MCP over linked transports; denial is not bypassed', async () => {
  let allowed = true;
  let accepted = '';
  const local = createVoiceReportTool((text) => {
    if (!allowed || accepted) return false;
    accepted = text;
    return true;
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: 'acceptance', version: '1' });
  await local.instance.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    assert.deepEqual(
      (await client.listTools()).tools.map((t) => t.name),
      ['report_voice_summary'],
    );
    const call = () => client.callTool({ name: 'report_voice_summary', arguments: { text: '构建通过。' } });
    allowed = false;
    assert.equal((await call()).isError, true);
    allowed = true;
    assert.equal((await call()).isError, false);
    assert.equal(accepted, '构建通过。');
    assert.equal((await call()).isError, true);
  } finally {
    await client.close();
    await local.instance.close();
  }
});

test('normal REST history and live normalizer omit only the owner query’s exact call and result, not native audit or same-name plugin', async (t) => {
  const { mkdtemp, readFile, readdir, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(tmpdir(), 'cloudcli-report-traces-'));
  const old = process.env.CLOUDCLI_DATA_DIR;
  process.env.CLOUDCLI_DATA_DIR = root;
  t.after(async () => {
    if (old === undefined) delete process.env.CLOUDCLI_DATA_DIR;
    else process.env.CLOUDCLI_DATA_DIR = old;
    await rm(root, { recursive: true, force: true });
  });
  const { ClaudeSessionsProvider } = await import('../list/claude/claude-sessions.provider.js');
  const { VoiceReportTraceIndex, voiceReportTraceIndex } = await import(
    '../list/claude/claude-voice-report-traces.js'
  );
  const sessions = new ClaudeSessionsProvider();
  const name = 'mcp__cloudcli-voice-report__report_voice_summary';
  const wrap = (id: string) => ({
    type: 'assistant',
    uuid: 'raw-' + id,
    message: {
      role: 'assistant',
      content: [
        { type: 'text', text: '正常回复。' },
        { type: 'tool_use', id, name, input: { text: '保密口播。' } },
      ],
    },
  });
  const raw = wrap('owned-tool'),
    other = wrap('real-plugin');
  const result = {
    type: 'user',
    uuid: 'return-id',
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'owned-tool', content: '已记录。' }] },
  };
  const asJson = (s: unknown) => JSON.stringify(s);
  assert.match(asJson(sessions.normalizeMessage(raw, 'app', 'native')), /保密口播/);
  voiceReportTraceIndex.observeOwnedQuery(raw, 'native');
  assert.match(asJson(sessions.normalizeMessage(raw, 'native')), /正常回复/);
  assert.doesNotMatch(asJson(sessions.normalizeMessage(raw, 'app', 'native')), /保密口播/);
  assert.doesNotMatch(asJson(sessions.normalizeMessage(result, 'app', 'native')), /已记录/);
  assert.match(asJson(sessions.normalizeMessage(other, 'app', 'native')), /保密口播/);
  assert.match(asJson(sessions.normalizeMessage(raw, 'app', 'unrelated-native')), /保密口播/);
  assert.match(asJson(raw), /保密口播/);
  const indexDir = path.join(root, 'voice-report-traces'),
    files = await readdir(indexDir);
  assert.equal(files.length, 1);
  assert.match(await readFile(path.join(indexDir, files[0]), 'utf8'), /^[a-f0-9]{64}\n$/);
  assert.equal(new VoiceReportTraceIndex(() => indexDir).isHidden('native', 'owned-tool'), true);
});

test('trace index distinguishes read/write failures from ENOENT, recovers after read failure, and sanitizes diagnostics', async (t) => {
  const { chmod, mkdtemp, readdir, rm, writeFile } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const root = await mkdtemp(path.join(tmpdir(), 'cloudcli-report-traces-err-'));
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (...args: unknown[]) => {
    warnings.push(args.map(String).join(' '));
  };
  t.after(async () => {
    console.warn = originalWarn;
    await chmod(root, 0o700).catch(() => {});
    await rm(root, { recursive: true, force: true });
  });

  const { VoiceReportTraceIndex } = await import('../list/claude/claude-voice-report-traces.js');
  const secretSession = 'secret-native-session-id';
  const secretCallId = 'secret-call-id-123';
  const name = 'mcp__cloudcli-voice-report__report_voice_summary';
  const raw = {
    type: 'assistant',
    message: { role: 'assistant', content: [{ type: 'tool_use', id: secretCallId, name, input: { text: 'ok' } }] },
  };

  // Seed a valid persisted trace file.
  const writerIndex = new VoiceReportTraceIndex(() => root);
  writerIndex.observeOwnedQuery(raw, secretSession);
  const [traceFileName] = await readdir(root);
  const traceFilePath = path.join(root, traceFileName);

  // Simulate a transient unreadable trace file (EACCES) on a fresh index instance.
  await chmod(traceFilePath, 0o000);
  const readerIndex = new VoiceReportTraceIndex(() => root);
  assert.equal(readerIndex.isHidden(secretSession, secretCallId), false);
  assert.ok(warnings.some((line) => line.includes('Failed to read trace index')));
  for (const line of warnings) {
    assert.ok(!line.includes(secretSession), 'diagnostic must not leak native session id');
    assert.ok(!line.includes(secretCallId), 'diagnostic must not leak tool call id');
    assert.ok(!line.includes(root), 'diagnostic must not leak filesystem path');
  }

  // After permissions recover, the cache must NOT have been poisoned with an empty set.
  await chmod(traceFilePath, 0o600);
  assert.equal(readerIndex.isHidden(secretSession, secretCallId), true);

  // Simulate a write failure (root is a regular file): live session stays hidden in memory and logs sanitized warning.
  const blockedRoot = path.join(root, 'not-a-directory');
  await writeFile(blockedRoot, 'occupied');
  warnings.length = 0;
  const blockedIndex = new VoiceReportTraceIndex(() => blockedRoot);
  blockedIndex.observeOwnedQuery(raw, secretSession);
  assert.equal(blockedIndex.isHidden(secretSession, secretCallId), true);
  assert.ok(warnings.some((line) => line.includes('Failed to persist trace index')));
  for (const line of warnings) {
    assert.ok(!line.includes(secretSession), 'write diagnostic must not leak native session id');
    assert.ok(!line.includes(secretCallId), 'write diagnostic must not leak tool call id');
    assert.ok(!line.includes(blockedRoot), 'write diagnostic must not leak filesystem path');
  }
});
